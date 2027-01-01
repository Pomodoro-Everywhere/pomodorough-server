package server

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"pomodorough/internal/store"
)

type accountTarget struct {
	userID     string
	generation int64
}

type accountJob func(ctx context.Context, userID string, generation int64, now time.Time) error

// accountWorker runs one kind of background job, one account at a time.
// Requests for an account that is already queued or running are dropped,
// because the next client request schedules the job again.
type accountWorker struct {
	name    string
	timeout time.Duration
	job     accountJob
	logger  *slog.Logger
	ctx     context.Context
	cancel  context.CancelFunc
	queue   chan accountTarget
	mu      sync.Mutex
	pending map[accountTarget]struct{}
	wg      sync.WaitGroup
}

// Sealing a long history for the first time, or folding a late event into it, calls Core
// more than once. A compaction that runs out of time starts again from zero, so the limit
// is well above the slowest run measured: 42 s for 8,000 sessions.
func newCompactionWorker(userStore *store.Store, historySealDays int, logger *slog.Logger) *accountWorker {
	return newAccountWorker("compaction", 2*time.Minute, logger, func(ctx context.Context, userID string, generation int64, now time.Time) error {
		_, err := userStore.CompactSyncV2DefaultForGeneration(ctx, userID, generation, now, historySealDays)
		return err
	})
}

// The fingerprint has its own worker so that a long replay never delays compaction.
func newFingerprintWorker(userStore *store.Store, logger *slog.Logger) *accountWorker {
	return newAccountWorker("fingerprint", 2*time.Minute, logger, userStore.RefreshSyncV2FingerprintForGeneration)
}

func newAccountWorker(name string, timeout time.Duration, logger *slog.Logger, job accountJob) *accountWorker {
	ctx, cancel := context.WithCancel(context.Background())
	worker := &accountWorker{
		name:    name,
		timeout: timeout,
		job:     job,
		logger:  logger,
		ctx:     ctx,
		cancel:  cancel,
		queue:   make(chan accountTarget, 256),
		pending: make(map[accountTarget]struct{}),
	}
	worker.wg.Add(1)
	go worker.run()
	return worker
}

func (w *accountWorker) schedule(userID string, generation int64) {
	if w == nil {
		return
	}
	target := accountTarget{userID: userID, generation: generation}
	w.mu.Lock()
	if _, exists := w.pending[target]; exists {
		w.mu.Unlock()
		return
	}
	w.pending[target] = struct{}{}
	w.mu.Unlock()
	select {
	case w.queue <- target:
	default:
		w.clearPending(target)
	}
}

func (w *accountWorker) close() {
	if w == nil {
		return
	}
	w.cancel()
	w.wg.Wait()
}

func (w *accountWorker) run() {
	defer w.wg.Done()
	for {
		select {
		case <-w.ctx.Done():
			return
		case target := <-w.queue:
			w.runOne(target)
		}
	}
}

func (w *accountWorker) runOne(target accountTarget) {
	defer w.clearPending(target)
	ctx, cancel := context.WithTimeout(w.ctx, w.timeout)
	defer cancel()
	if err := w.job(ctx, target.userID, target.generation, time.Now()); err != nil {
		if w.ctx.Err() == nil && w.logger != nil {
			w.logger.Warn("background sync v2 job failed", "job", w.name, "generation", target.generation, "error", err)
		}
	}
}

func (w *accountWorker) clearPending(target accountTarget) {
	w.mu.Lock()
	delete(w.pending, target)
	w.mu.Unlock()
}
