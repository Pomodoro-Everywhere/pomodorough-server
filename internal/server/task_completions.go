package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"pomodorough/internal/store"
)

type completionBatch []json.RawMessage

// Reject duplicate or case-folded envelope keys before forwarding the original
// edits to the core's strict decoder.
func (b *completionBatch) UnmarshalJSON(raw []byte) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	if open, err := d.Token(); err != nil || open != json.Delim('{') {
		return store.ErrInvalidCompletion
	}
	if key, err := d.Token(); err != nil || key != "changes" {
		return store.ErrInvalidCompletion
	}
	var edits []json.RawMessage
	if err := d.Decode(&edits); err != nil || edits == nil || len(edits) > 256 || d.More() {
		return store.ErrInvalidCompletion
	}
	*b = edits
	return nil
}

func (s *Server) handleTaskCompletions(w http.ResponseWriter, r *http.Request, identity principal) {
	// requireMutation has already checked the supplied value. Unlike legacy
	// sync clients, every completion client knows the account incarnation.
	if r.Header.Get(accountIncarnationHeader) == "" {
		writeAPIError(w, r, http.StatusConflict, "account incarnation required")
		return
	}
	var batch completionBatch
	if err := decodeJSON(w, r, 128<<10, &batch); err != nil {
		writeAPIError(w, r, http.StatusBadRequest, "invalid task completion batch")
		return
	}
	result, err := s.store.SyncTaskCompletions(r.Context(), identity.UserID, identity.Generation, batch, time.Now())
	switch {
	case isUnauthorized(err):
		writeAPIError(w, r, http.StatusUnauthorized, "unauthorized")
	case errors.Is(err, store.ErrInvalidCompletion):
		writeAPIError(w, r, http.StatusBadRequest, "invalid task completion batch")
	case errors.Is(err, store.ErrRevisionExhausted):
		writeAPIError(w, r, http.StatusConflict, "revision exhausted")
	case err != nil:
		s.writeSyncMutationError(w, r, err)
	default:
		writeJSON(w, r, http.StatusOK, result)
		if result.Changed {
			s.hub.publish(identity.UserID, identity.Generation, result.Revision)
		}
	}
}
