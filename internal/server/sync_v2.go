package server

import (
	"errors"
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
	if s.writeSyncV2Error(w, r, err) {
		return
	}
	if result.NeedsCompaction {
		s.compaction.schedule(identity.UserID, identity.Generation)
	}
	if result.NeedsFingerprint {
		s.fingerprints.schedule(identity.UserID, identity.Generation)
	}
	if result.Changed || request.CutoverRevision != nil {
		s.hub.notifyEventLog(identity)
	}
	if result.Changed {
		s.push.enqueue(identity.UserID, identity.Generation, request.DeviceID, PushWakePayload{
			Type:         "sync_v2_head",
			LogEpoch:     result.LogEpoch,
			HeadSeq:      result.HeadSeq,
			TimerChanged: result.HasTimerChange,
		})
	}
	writeEventLogPage(w, r, identity, result)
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
	if s.writeSyncV2Error(w, r, err) {
		return
	}
	s.hub.notifyEventLog(identity)
	s.push.enqueue(identity.UserID, identity.Generation, request.DeviceID, PushWakePayload{
		Type:         "sync_v2_head",
		LogEpoch:     result.LogEpoch,
		HeadSeq:      result.HeadSeq,
		TimerChanged: true,
	})
	writeEventLogPage(w, r, identity, result)
}

func writeEventLogPage(w http.ResponseWriter, r *http.Request, identity principal, result store.SyncV2Result) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, r, http.StatusOK, struct {
		store.SyncV2Result
		AccountIncarnation string `json:"accountIncarnation"`
	}{result, accountIncarnation(identity)})
}

func (s *Server) writeSyncV2Error(w http.ResponseWriter, r *http.Request, err error) bool {
	if err == nil {
		return false
	}
	if isUnauthorized(err) {
		writeAPIError(w, r, http.StatusUnauthorized, "unauthorized")
		return true
	}
	if errors.Is(err, store.ErrInvalidSyncV2Request) {
		writeAPIError(w, r, http.StatusBadRequest, err.Error())
		return true
	}
	if errors.Is(err, store.ErrSyncV2EpochMismatch) || errors.Is(err, store.ErrCutoverRequired) || errors.Is(err, store.ErrRevisionConflict) {
		writeAPIError(w, r, http.StatusConflict, err.Error())
		return true
	}
	s.writeSyncMutationError(w, r, err)
	return true
}
