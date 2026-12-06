package server

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func openGraceStream(t *testing.T, url, token string) (*http.Response, *bufio.Scanner) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, url+"/api/v1/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		t.Fatalf("open SSE status=%d", response.StatusCode)
	}
	scanner := bufio.NewScanner(response.Body)
	if revision := scanNextRevision(t, scanner); revision != 0 {
		response.Body.Close()
		t.Fatalf("initial revision=%d want 0", revision)
	}
	return response, scanner
}

func assertGraceStreamClosed(t *testing.T, scanner *bufio.Scanner) {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- graceStreamEnds(scanner) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("stream did not reach EOF after shutdown")
	}
}

// graceStreamEnds reads a stream whose initial revision was already consumed
// and reports an error when it publishes anything but comments or event names
// before EOF. It touches no testing.T, so it can run on any goroutine.
func graceStreamEnds(scanner *bufio.Scanner) error {
	for scanner.Scan() {
		text := scanner.Text()
		if text == "" || text[0] == ':' || strings.HasPrefix(text, "event:") {
			continue
		}
		return fmt.Errorf("stream published %q after shutdown", text)
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("stream ended with a read error after shutdown: %w", err)
	}
	return nil
}

func hubSubscriberCount(application *Server) int {
	application.hub.mu.Lock()
	defer application.hub.mu.Unlock()
	count := 0
	for _, subs := range application.hub.subscribers {
		count += len(subs)
	}
	return count
}

func streamPermitCount(application *Server, userID string) int {
	application.streamLimiter.mu.Lock()
	defer application.streamLimiter.mu.Unlock()
	return application.streamLimiter.active[userID]
}

func TestR48S04HealthySSEShutdownEndsStreams(t *testing.T) {
	fixture := newServerFixture(t)
	fixture.application.streamKeepaliveInterval = time.Hour
	testServer := httptest.NewServer(fixture.handler)
	defer testServer.Close()
	first, firstScan := openGraceStream(t, testServer.URL, fixture.accessToken)
	defer first.Body.Close()
	second, secondScan := openGraceStream(t, testServer.URL, fixture.accessToken)
	defer second.Body.Close()
	if got := hubSubscriberCount(fixture.application); got != 2 {
		t.Fatalf("subscribers=%d want 2", got)
	}
	if got := streamPermitCount(fixture.application, fixture.userID); got != 2 {
		t.Fatalf("permits=%d want 2", got)
	}
	fixture.application.Shutdown()
	assertGraceStreamClosed(t, firstScan)
	assertGraceStreamClosed(t, secondScan)
	deadline := time.Now().Add(2 * time.Second)
	for hubSubscriberCount(fixture.application) != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := hubSubscriberCount(fixture.application); got != 0 {
		t.Fatalf("subscribers after shutdown=%d want 0", got)
	}
	deadline = time.Now().Add(2 * time.Second)
	for streamPermitCount(fixture.application, fixture.userID) != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := streamPermitCount(fixture.application, fixture.userID); got != 0 {
		t.Fatalf("permits after shutdown=%d want 0", got)
	}
	request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/healthz", nil)
	finite, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	finite.Body.Close()
	if finite.StatusCode != http.StatusOK {
		t.Fatalf("finite status=%d want 200", finite.StatusCode)
	}
}

// postShutdownStreamBudget is generous on purpose: a stream that is opened
// after shutdown ends at once, so only a real block can use it up, not a
// loaded machine (R55-S03).
const postShutdownStreamBudget = 30 * time.Second

// postShutdownStreamOutcome opens a stream and reads it to EOF. It runs on a
// second goroutine, so it reports through its error instead of testing.T,
// and ctx lets the test goroutine end the request when the budget runs out.
func postShutdownStreamOutcome(ctx context.Context, url, token string) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/api/v1/stream", nil)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return fmt.Errorf("open SSE: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("open SSE status=%d", response.StatusCode)
	}
	scanner := bufio.NewScanner(response.Body)
	for scanner.Scan() {
		if line := scanner.Text(); strings.HasPrefix(line, "data: ") {
			if line != `data: {"revision":0}` {
				return fmt.Errorf("initial revision line %q, want revision 0", line)
			}
			return graceStreamEnds(scanner)
		}
	}
	return fmt.Errorf("stream ended before its initial revision: %v", scanner.Err())
}

func TestR48S04PostShutdownStreamsDoNotBlock(t *testing.T) {
	fixture := newServerFixture(t)
	fixture.application.streamKeepaliveInterval = time.Hour
	testServer := httptest.NewServer(fixture.handler)
	defer testServer.Close()
	fixture.application.Shutdown()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	outcome := make(chan error, 1)
	go func() { outcome <- postShutdownStreamOutcome(ctx, testServer.URL, fixture.accessToken) }()
	select {
	case err := <-outcome:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(postShutdownStreamBudget):
		t.Fatalf("post-shutdown stream blocked graceful finish for %v", postShutdownStreamBudget)
	}
}

func TestR48S04HubShutdownIsIdempotent(t *testing.T) {
	hub := newRevisionHub()
	updates, unsubscribe := hub.subscribe("account", 1)
	defer unsubscribe()
	hub.shutdown()
	if _, open := <-updates; open {
		t.Fatal("stream remained open after shutdown")
	}
	hub.shutdown()
	closed, release := hub.subscribe("account", 1)
	defer release()
	if _, open := <-closed; open {
		t.Fatal("post-shutdown subscribe remained open")
	}
}
