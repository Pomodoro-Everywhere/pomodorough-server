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
	phaseEndQuickRetries   = 3
	// phaseEndMaxSleep bounds the wait so that a wall clock step cannot delay
	// an announcement for long.
	phaseEndMaxSleep = time.Minute
	// phaseEndMaxDiscoveryDelay bounds how often accounts that stay unreadable
	// make the scheduler open every account again.
	phaseEndMaxDiscoveryDelay = time.Hour
)

// phaseEndAccount is what the scheduler remembers about one account with a
// registered browser. The schedule itself is always derived from the log.
type phaseEndAccount struct {
	due       time.Time
	announced map[string]struct{}
	failures  int
	// silentBefore keeps phase ends from before the browser registered quiet. It
	// is zero for an account that was already registered at startup.
	silentBefore time.Time
}

// neverRead is true until the first successful read of the log.
func (a *phaseEndAccount) neverRead() bool {
	return a.announced == nil
}

// phaseEndScheduler tells browsers when a focus or break ends. Browsers must
// show a notification for every push, so they get this one instead of the
// silent wake that other devices get for each log change.
type phaseEndScheduler struct {
	store *store.Store
	// announce returns false when the push queue is full.
	announce func(target accountTarget, end store.PhaseEnd) bool
	logger   *slog.Logger
	ctx      context.Context
	cancel   context.CancelFunc
	wake     chan struct{}
	wg       sync.WaitGroup
	mu       sync.Mutex
	// changed holds the time a browser registered, or zero for a timer change.
	changed map[accountTarget]time.Time
	// The fields below belong to the run goroutine.
	accounts       map[accountTarget]*phaseEndAccount
	discoverAt     time.Time
	discoveryDelay time.Duration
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
		changed:  make(map[accountTarget]time.Time),
		accounts: make(map[accountTarget]*phaseEndAccount),
	}
	scheduler.wg.Add(1)
	go scheduler.run()
	return scheduler
}

// timerChanged asks for a new schedule. A change that arrives during a refresh
// causes another one.
func (s *phaseEndScheduler) timerChanged(userID string, generation int64) {
	s.noteChange(accountTarget{userID: userID, generation: generation}, time.Time{})
}

func (s *phaseEndScheduler) browserRegistered(userID string, generation int64) {
	s.noteChange(accountTarget{userID: userID, generation: generation}, time.Now())
}

func (s *phaseEndScheduler) noteChange(target accountTarget, registeredAt time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.changed[target].IsZero() {
		s.changed[target] = registeredAt
	}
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
		if !s.discoverAt.IsZero() && !s.discoverAt.After(time.Now()) {
			s.loadAccounts()
		}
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

// loadAccounts finds the accounts to watch after a start. It runs again later
// when some of them could not be read.
func (s *phaseEndScheduler) loadAccounts() {
	now := time.Now()
	refs, err := s.store.AccountsWithBrowserPush(s.ctx, now)
	s.discoverAt = time.Time{}
	if err != nil {
		s.warn("phase end accounts could not all be read", err)
		s.discoveryDelay = min(max(2*s.discoveryDelay, phaseEndMaxSleep), phaseEndMaxDiscoveryDelay)
		s.discoverAt = now.Add(s.discoveryDelay)
	}
	for _, ref := range refs {
		target := accountTarget{userID: ref.UserID, generation: ref.Generation}
		if s.accounts[target] == nil {
			s.accounts[target] = &phaseEndAccount{due: now}
		}
	}
}

func (s *phaseEndScheduler) takeReady(now time.Time) []accountTarget {
	s.mu.Lock()
	defer s.mu.Unlock()
	ready := s.changed
	s.changed = make(map[accountTarget]time.Time)
	for target, registeredAt := range ready {
		s.noteRegistration(target, registeredAt)
	}
	for target, account := range s.accounts {
		if !account.due.IsZero() && !account.due.After(now) {
			ready[target] = time.Time{}
		}
	}
	targets := make([]accountTarget, 0, len(ready))
	for target := range ready {
		targets = append(targets, target)
	}
	return targets
}

// noteRegistration keeps the registration time through failed reads. Browsers
// that were registered before keep hearing every phase end.
func (s *phaseEndScheduler) noteRegistration(target accountTarget, registeredAt time.Time) {
	account := s.accounts[target]
	if registeredAt.IsZero() || (account != nil && (!account.neverRead() || account.silentBefore.IsZero())) {
		return
	}
	s.accounts[target] = &phaseEndAccount{silentBefore: registeredAt}
}

func (s *phaseEndScheduler) untilNextDue(now time.Time) time.Duration {
	wait := phaseEndMaxSleep
	if !s.discoverAt.IsZero() {
		wait = min(wait, s.discoverAt.Sub(now))
	}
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
		account = &phaseEndAccount{silentBefore: time.Now()}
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
// to announce, or a late event resumed it and it can end again. A phase end that
// does not fit in the push queue stays unannounced and is tried again.
func (s *phaseEndScheduler) announceReached(target accountTarget, account *phaseEndAccount, reached []store.PhaseEnd) {
	announced := make(map[string]struct{}, len(reached))
	for _, end := range reached {
		_, done := account.announced[end.TimerID]
		silent := end.EndsAtMs < account.silentBefore.UnixMilli()
		if done || silent || s.announce(target, end) {
			announced[end.TimerID] = struct{}{}
			continue
		}
		if retryAt := time.Now().Add(phaseEndRetryDelay); account.due.IsZero() || retryAt.Before(account.due) {
			account.due = retryAt
		}
	}
	account.announced = announced
}

func (s *phaseEndScheduler) retryLater(target accountTarget, account *phaseEndAccount, err error) {
	gone := errors.Is(err, store.ErrAccountGenerationChanged) || errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrAccountDeleted)
	if gone {
		delete(s.accounts, target)
		return
	}
	s.warn("phase end schedule failed", err)
	account.failures++
	delay := phaseEndRetryDelay
	if account.failures > phaseEndQuickRetries {
		delay = phaseEndMaxSleep
	}
	account.due = time.Now().Add(delay)
}

func (s *phaseEndScheduler) warn(message string, err error) {
	if s.ctx.Err() == nil && s.logger != nil {
		s.logger.Warn(message, "error", err)
	}
}
