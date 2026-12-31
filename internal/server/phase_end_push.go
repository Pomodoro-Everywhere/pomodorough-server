package server

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"pomodorough/internal/store"
)

const (
	phaseEndPayloadType = "timer_phase_end"
	// phaseEndLookback is how late a phase end may still be announced, after a
	// restart or a late upload.
	phaseEndLookback       = 2 * time.Minute
	phaseEndRefreshTimeout = 10 * time.Second
	phaseEndRetryDelay     = 15 * time.Second
	phaseEndMaxFailures    = 3
	// phaseEndMaxSleep bounds the wait so that a wall clock step cannot delay
	// an announcement for long.
	phaseEndMaxSleep = time.Minute
)

// phaseEndAccount is what the scheduler remembers about one account with a
// registered browser. The schedule itself is always derived from the log.
type phaseEndAccount struct {
	due       time.Time
	announced map[string]struct{}
	failures  int
	// silentUntilRead keeps phase ends from before the account was first seen quiet.
	silentUntilRead bool
}

// phaseEndScheduler tells browsers when a focus or break ends. Browsers must
// show a notification for every push, so they get this one instead of the
// silent wake that other devices get for each log change.
type phaseEndScheduler struct {
	store    *store.Store
	announce func(target accountTarget, end store.PhaseEnd)
	logger   *slog.Logger
	ctx      context.Context
	cancel   context.CancelFunc
	wake     chan struct{}
	wg       sync.WaitGroup
	mu       sync.Mutex
	changed  map[accountTarget]struct{}
	// accounts belongs to the run goroutine.
	accounts map[accountTarget]*phaseEndAccount
}

func newPhaseEndScheduler(userStore *store.Store, push *pushDispatcher, logger *slog.Logger) *phaseEndScheduler {
	if push == nil || push.notifier == nil {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	scheduler := &phaseEndScheduler{
		store:    userStore,
		announce: push.enqueuePhaseEnd,
		logger:   logger,
		ctx:      ctx,
		cancel:   cancel,
		wake:     make(chan struct{}, 1),
		changed:  make(map[accountTarget]struct{}),
		accounts: make(map[accountTarget]*phaseEndAccount),
	}
	scheduler.wg.Add(1)
	go scheduler.run()
	return scheduler
}

// accountChanged asks for a new schedule after a timer change or a new browser
// registration. A change that arrives during a refresh causes another one.
func (s *phaseEndScheduler) accountChanged(userID string, generation int64) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.changed[accountTarget{userID: userID, generation: generation}] = struct{}{}
	s.mu.Unlock()
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *phaseEndScheduler) close() {
	if s == nil {
		return
	}
	s.cancel()
	s.wg.Wait()
}

func (s *phaseEndScheduler) run() {
	defer s.wg.Done()
	s.loadAccounts()
	for {
		for _, target := range s.takeReady(time.Now()) {
			if s.ctx.Err() != nil {
				return
			}
			s.refresh(target)
		}
		timer := time.NewTimer(s.untilNextDue(time.Now()))
		select {
		case <-s.ctx.Done():
			timer.Stop()
			return
		case <-s.wake:
		case <-timer.C:
		}
		timer.Stop()
	}
}

func (s *phaseEndScheduler) loadAccounts() {
	now := time.Now()
	refs, err := s.store.AccountsWithBrowserPush(s.ctx, now)
	if err != nil {
		s.warn("phase end accounts could not all be read", err)
	}
	for _, ref := range refs {
		s.accounts[accountTarget{userID: ref.UserID, generation: ref.Generation}] = &phaseEndAccount{due: now}
	}
}

func (s *phaseEndScheduler) takeReady(now time.Time) []accountTarget {
	s.mu.Lock()
	defer s.mu.Unlock()
	ready := s.changed
	s.changed = make(map[accountTarget]struct{})
	for target, account := range s.accounts {
		if !account.due.IsZero() && !account.due.After(now) {
			ready[target] = struct{}{}
		}
	}
	targets := make([]accountTarget, 0, len(ready))
	for target := range ready {
		targets = append(targets, target)
	}
	return targets
}

func (s *phaseEndScheduler) untilNextDue(now time.Time) time.Duration {
	wait := phaseEndMaxSleep
	for _, account := range s.accounts {
		if !account.due.IsZero() {
			wait = min(wait, account.due.Sub(now))
		}
	}
	return max(wait, 0)
}

func (s *phaseEndScheduler) refresh(target accountTarget) {
	account := s.accounts[target]
	if account == nil {
		account = &phaseEndAccount{silentUntilRead: true}
		s.accounts[target] = account
	}
	ctx, cancel := context.WithTimeout(s.ctx, phaseEndRefreshTimeout)
	defer cancel()
	ends, err := s.store.PhaseEndsForGeneration(ctx, target.userID, target.generation, time.Now(), phaseEndLookback)
	if err != nil {
		s.retryLater(target, account, err)
		return
	}
	if !ends.HasBrowser {
		delete(s.accounts, target)
		return
	}
	account.failures = 0
	account.due = time.Time{}
	if ends.Next != nil {
		account.due = time.UnixMilli(ends.Next.EndsAtMs)
	}
	s.announceReached(target, account, ends.Reached)
}

// announceReached forgets a timer that is no longer in reached. It is too old
// to announce, or a late event resumed it and it can end again.
func (s *phaseEndScheduler) announceReached(target accountTarget, account *phaseEndAccount, reached []store.PhaseEnd) {
	announced := make(map[string]struct{}, len(reached))
	for _, end := range reached {
		announced[end.TimerID] = struct{}{}
		if _, done := account.announced[end.TimerID]; !done && !account.silentUntilRead {
			s.announce(target, end)
		}
	}
	account.announced = announced
	account.silentUntilRead = false
}

func (s *phaseEndScheduler) retryLater(target accountTarget, account *phaseEndAccount, err error) {
	gone := errors.Is(err, store.ErrAccountGenerationChanged) || errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrAccountDeleted)
	if gone {
		delete(s.accounts, target)
		return
	}
	s.warn("phase end schedule failed", err)
	account.failures++
	account.due = time.Now().Add(phaseEndRetryDelay)
	if account.failures >= phaseEndMaxFailures {
		// The next timer change starts over.
		account.due, account.failures = time.Time{}, 0
	}
}

func (s *phaseEndScheduler) warn(message string, err error) {
	if s.ctx.Err() == nil && s.logger != nil {
		s.logger.Warn(message, "error", err)
	}
}
