package server

import (
	"net/http"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/store"
)

func (s *Server) handleSyncV2(w http.ResponseWriter, r *http.Request, identity principal) {
	var request store.SyncV2Request
	if err := decodeJSON(w, r, maxSyncBody, &request); err != nil {
		writeAPIError(w, r, http.StatusBadRequest, "invalid sync v2 request")
		return
	}
	if !validID(request.DeviceID) {
		writeAPIError(w, r, http.StatusBadRequest, "invalid deviceId")
		return
	}
	if identity.Method == "bearer" && !authn.EqualString(identity.DeviceID, request.DeviceID) {
		writeAPIError(w, r, http.StatusForbidden, "device mismatch")
		return
	}
	result, err := s.store.SyncV2ForGeneration(r.Context(), identity.UserID, identity.Generation, request, time.Now())
	if isUnauthorized(err) {
		writeAPIError(w, r, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err != nil {
		s.writeSyncMutationError(w, r, err)
		return
	}
	if result.Changed {
		s.hub.publish(identity.UserID, identity.Generation, result.HeadSeq)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, r, http.StatusOK, result)
}

func (s *Server) handleSyncV2Reset(w http.ResponseWriter, r *http.Request, identity principal) {
	var request store.SyncV2ResetRequest
	if err := decodeJSON(w, r, maxSyncBody, &request); err != nil {
		writeAPIError(w, r, http.StatusBadRequest, "invalid sync v2 reset request")
		return
	}
	if !validID(request.DeviceID) {
		writeAPIError(w, r, http.StatusBadRequest, "invalid deviceId")
		return
	}
	if identity.Method == "bearer" && !authn.EqualString(identity.DeviceID, request.DeviceID) {
		writeAPIError(w, r, http.StatusForbidden, "device mismatch")
		return
	}
	result, err := s.store.ResetSyncV2ForGeneration(r.Context(), identity.UserID, identity.Generation, request, time.Now())
	if isUnauthorized(err) {
		writeAPIError(w, r, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err != nil {
		s.writeSyncMutationError(w, r, err)
		return
	}
	s.hub.publish(identity.UserID, identity.Generation, max(result.HeadSeq, result.LogEpoch))
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, r, http.StatusOK, result)
}
