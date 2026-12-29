package server

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"pomodorough/internal/store"
)

type compactionTarget struct {
	userID     string
	generation int64
}

type compactionWorker struct {
	store   *store.Store
	logger  *slog.Logger
	ctx     context.Context
	cancel  context.CancelFunc
	queue   chan compactionTarget
	mu      sync.Mutex
	pending map[compactionTarget]struct{}
	wg      sync.WaitGroup
}

func newCompactionWorker(userStore *store.Store, logger *slog.Logger) *compactionWorker {
	ctx, cancel := context.WithCancel(context.Background())
	worker := &compactionWorker{
		store:   userStore,
		logger:  logger,
		ctx:     ctx,
		cancel:  cancel,
		queue:   make(chan compactionTarget, 256),
		pending: make(map[compactionTarget]struct{}),
	}
	worker.wg.Add(1)
	go worker.run()
	return worker
}

func (w *compactionWorker) schedule(userID string, generation int64) {
	if w == nil || w.store == nil {
		return
	}
	target := compactionTarget{userID: userID, generation: generation}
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

func (w *compactionWorker) close() {
	if w == nil {
		return
	}
	w.cancel()
	w.wg.Wait()
}

func (w *compactionWorker) run() {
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

func (w *compactionWorker) runOne(target compactionTarget) {
	defer w.clearPending(target)
	ctx, cancel := context.WithTimeout(w.ctx, 30*time.Second)
	defer cancel()
	if _, err := w.store.CompactSyncV2DefaultForGeneration(ctx, target.userID, target.generation, time.Now()); err != nil {
		if w.ctx.Err() == nil && w.logger != nil {
			w.logger.Warn("background sync v2 compaction failed", "generation", target.generation, "error", err)
		}
	}
}

func (w *compactionWorker) clearPending(target compactionTarget) {
	w.mu.Lock()
	delete(w.pending, target)
	w.mu.Unlock()
}
