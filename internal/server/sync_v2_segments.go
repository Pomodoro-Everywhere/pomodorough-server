package server

import (
	"errors"
	"net/http"

	"pomodorough/internal/store"
)

func (s *Server) handleListSyncV2Segments(w http.ResponseWriter, r *http.Request, identity principal) {
	refs, err := s.store.ListSyncV2HistorySegmentsForGeneration(r.Context(), identity.UserID, identity.Generation)
	if err != nil {
		s.writeSyncV2Error(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"segments": refs})
}

func (s *Server) handleGetSyncV2Segment(w http.ResponseWriter, r *http.Request, identity principal) {
	segmentID := r.PathValue("segmentId")
	rec, err := s.store.GetSyncV2HistorySegmentForGeneration(r.Context(), identity.UserID, identity.Generation, segmentID)
	if err != nil {
		if errors.Is(err, store.ErrInvalidHistorySegment) {
			writeAPIError(w, r, http.StatusBadRequest, "invalid segmentId")
			return
		}
		if errors.Is(err, store.ErrHistorySegmentNotFound) {
			writeAPIError(w, r, http.StatusNotFound, "history segment not found")
			return
		}
		s.writeSyncV2Error(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("ETag", `"`+rec.SHA256+`"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(rec.Body)
}
