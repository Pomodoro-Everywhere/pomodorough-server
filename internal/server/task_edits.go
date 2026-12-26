package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"pomodorough/internal/store"
)

const maxTaskEditBatch = 256

var errInvalidTaskEdits = errors.New("invalid task edit batch")

type taskEditBatch []json.RawMessage

// Reject duplicate or case-folded envelope keys before forwarding the original
// edits to the core's strict decoder.
func (b *taskEditBatch) UnmarshalJSON(raw []byte) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	if open, err := d.Token(); err != nil || open != json.Delim('{') {
		return errInvalidTaskEdits
	}
	if key, err := d.Token(); err != nil || key != "changes" {
		return errInvalidTaskEdits
	}
	var edits []json.RawMessage
	if err := d.Decode(&edits); err != nil || edits == nil || len(edits) > maxTaskEditBatch || d.More() {
		return errInvalidTaskEdits
	}
	*b = edits
	return nil
}

// taskEditExchange is a route that merges a device's offline edits and answers
// with the winning edit of every task.
type taskEditExchange struct {
	invalid        error
	invalidMessage string
	merge          func(ctx context.Context, identity principal, batch taskEditBatch, now time.Time) (mergedTaskEdits, error)
}

type mergedTaskEdits struct {
	body     any
	revision int64
	changed  bool
}

func (s *Server) handleTaskCompletions(w http.ResponseWriter, r *http.Request, identity principal) {
	s.exchangeTaskEdits(w, r, identity, taskEditExchange{
		invalid: store.ErrInvalidCompletion, invalidMessage: "invalid task completion batch",
		merge: func(ctx context.Context, identity principal, batch taskEditBatch, now time.Time) (mergedTaskEdits, error) {
			result, err := s.store.SyncTaskCompletions(ctx, identity.UserID, identity.Generation, batch, now)
			return mergedTaskEdits{result, result.Revision, result.Changed}, err
		},
	})
}

func (s *Server) handleTaskPlans(w http.ResponseWriter, r *http.Request, identity principal) {
	s.exchangeTaskEdits(w, r, identity, taskEditExchange{
		invalid: store.ErrInvalidPlan, invalidMessage: "invalid task plan batch",
		merge: func(ctx context.Context, identity principal, batch taskEditBatch, now time.Time) (mergedTaskEdits, error) {
			result, err := s.store.SyncTaskPlans(ctx, identity.UserID, identity.Generation, batch, now)
			return mergedTaskEdits{result, result.Revision, result.Changed}, err
		},
	})
}

func (s *Server) exchangeTaskEdits(w http.ResponseWriter, r *http.Request, identity principal, exchange taskEditExchange) {
	// requireMutation has already checked the supplied value. Unlike legacy
	// sync clients, every client of these routes knows the account incarnation.
	if r.Header.Get(accountIncarnationHeader) == "" {
		writeAPIError(w, r, http.StatusConflict, "account incarnation required")
		return
	}
	var batch taskEditBatch
	if err := decodeJSON(w, r, 128<<10, &batch); err != nil {
		writeAPIError(w, r, http.StatusBadRequest, exchange.invalidMessage)
		return
	}
	result, err := exchange.merge(r.Context(), identity, batch, time.Now())
	switch {
	case isUnauthorized(err):
		writeAPIError(w, r, http.StatusUnauthorized, "unauthorized")
	case errors.Is(err, exchange.invalid):
		writeAPIError(w, r, http.StatusBadRequest, exchange.invalidMessage)
	case errors.Is(err, store.ErrRevisionExhausted):
		writeAPIError(w, r, http.StatusConflict, "revision exhausted")
	case err != nil:
		s.writeSyncMutationError(w, r, err)
	default:
		writeJSON(w, r, http.StatusOK, result.body)
		if result.changed {
			s.hub.publish(identity.UserID, identity.Generation, result.revision)
		}
	}
}
