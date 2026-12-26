package server

import (
	"fmt"
	"net/http"
	"time"

	"pomodorough/internal/store"
)

func (s *Server) handleEventStream(w http.ResponseWriter, r *http.Request, identity principal) {
	release, allowed := s.streamLimiter.acquire(identity.UserID)
	if !allowed {
		s.writeRateLimit(w, r, "account_stream", 30*time.Second)
		return
	}
	defer release()
	updates, unsubscribe := s.hub.subscribeScope(revisionScope{identity.UserID, identity.Generation},
		revisionSubscription{eventLog: true, sessionID: identity.SessionID, deviceID: identity.DeviceID})
	defer unsubscribe()
	head, err := s.store.EventLogHead(r.Context(), identity.UserID, identity.Generation)
	if s.writeSyncV2Error(w, r, err) {
		return
	}
	setStreamHeaders(w)
	stream := revisionStream{w: w, controller: http.NewResponseController(w), logger: s.logger}
	keepalive := time.NewTicker(s.streamKeepaliveInterval)
	defer keepalive.Stop()
	for {
		if err := stream.writeHead(head); err != nil {
			stream.logWriteError("write event log head", err)
			return
		}
		select {
		case <-r.Context().Done():
			return
		case _, open := <-updates:
			if !open {
				return
			}
		case <-keepalive.C:
		}
		head, err = s.store.EventLogHead(r.Context(), identity.UserID, identity.Generation)
		if err != nil {
			stream.logWriteError("read event log head", err)
			return
		}
	}
}

func (stream revisionStream) writeHead(head store.EventLogHead) error {
	if err := stream.controller.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(stream.w, "event: head\ndata: {\"logEpoch\":%d,\"headSeq\":%d}\n\n",
		head.LogEpoch, head.HeadSeq); err != nil {
		return err
	}
	return stream.controller.Flush()
}
