package store

import (
	"context"
	"testing"
	"time"

	"pomodorough/internal/timer"
)

const openEndedPlanMs = int64(25 * 60_000)

func openEndedStart(deviceID string, at time.Time) timer.Command {
	command := testTimerCommand("command-0001", deviceID, "timer-000001", "start", 1, at)
	command.OpenEnded = true
	return command
}

func TestOpenEndedFocusCountsPastItsPlanUntilFinish(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, "open-ended-finish-subject")
	defer db.Close()
	deviceID := "device-0001"
	start := SyncRequest{DeviceID: deviceID, Commands: []timer.Command{openEndedStart(deviceID, now)}}
	if _, err := userStore.Sync(ctx, db, userID, start, now); err != nil {
		t.Fatal(err)
	}

	overtime := now.Add(40 * time.Minute)
	running, err := userStore.Sync(ctx, db, userID, SyncRequest{DeviceID: deviceID}, overtime)
	if err != nil {
		t.Fatal(err)
	}
	canonical := running.CanonicalTimer
	if canonical == nil || canonical.Status != "running" || !canonical.OpenEnded {
		t.Fatalf("canonical at 40 minutes = %#v, want a running open-ended focus", canonical)
	}
	if !coreTimesEqual(canonical.StartedAt, now.UTC().Format(time.RFC3339Nano)) {
		t.Fatalf("startedAt = %q, want %s", canonical.StartedAt, now)
	}

	finish := testTimerCommand("command-0002", deviceID, "timer-000001", "finish", 2, overtime)
	finish.ObservedElapsedMs = 40 * 60_000
	finished, err := userStore.Sync(ctx, db, userID, SyncRequest{DeviceID: deviceID, Commands: []timer.Command{finish}}, overtime)
	if err != nil {
		t.Fatal(err)
	}
	if len(finished.History) != 1 {
		t.Fatalf("history = %#v, want one row", finished.History)
	}
	row := finished.History[0]
	if !row.OpenEnded || row.ElapsedMs == nil || *row.ElapsedMs != 40*60_000 || row.PlannedDurationMs != openEndedPlanMs {
		t.Fatalf("history row = %#v, want 40 minutes on a 25 minute plan", row)
	}
}

func TestOpenEndedFocusCompletesAtFourHours(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, "open-ended-limit-subject")
	defer db.Close()
	deviceID := "device-0001"
	start := SyncRequest{DeviceID: deviceID, Commands: []timer.Command{openEndedStart(deviceID, now)}}
	if _, err := userStore.Sync(ctx, db, userID, start, now); err != nil {
		t.Fatal(err)
	}
	beforeLimit := now.Add(4*time.Hour - time.Second)
	if history, _, _, err := userStore.History(ctx, db, userID, beforeLimit); err != nil || len(history) != 0 {
		t.Fatalf("history before the limit = %#v, %v; want none", history, err)
	}
	history, _, changed, err := userStore.History(ctx, db, userID, now.Add(5*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !changed || len(history) != 1 || history[0].ElapsedMs == nil || *history[0].ElapsedMs != maximumTimerDurationMs {
		t.Fatalf("history after the limit = %#v, changed %t; want one four hour row", history, changed)
	}
}

// The stream may skip a projection only while the running timer cannot have
// completed, and an open-ended timer completes at its limit, not at its plan.
func TestStreamRevisionStaysStablePastAnOpenEndedPlan(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for name, test := range map[string]struct {
		openEnded bool
		after     time.Duration
		stable    bool
	}{
		"ordinary focus inside its plan":    {false, 10 * time.Minute, true},
		"ordinary focus past its plan":      {false, 26 * time.Minute, false},
		"open-ended focus past its plan":    {true, 26 * time.Minute, true},
		"open-ended focus past its limit":   {true, 4*time.Hour + time.Second, false},
		"open-ended focus inside its limit": {true, 4*time.Hour - time.Minute, true},
	} {
		t.Run(name, func(t *testing.T) {
			userStore, db, userID, now := openTestUser(t, "open-ended-stream-subject")
			defer db.Close()
			command := openEndedStart("device-0001", now)
			command.OpenEnded = test.openEnded
			if _, err := userStore.Sync(ctx, db, userID, SyncRequest{DeviceID: "device-0001", Commands: []timer.Command{command}}, now); err != nil {
				t.Fatal(err)
			}
			_, stable, err := checkStreamRevisionStable(ctx, db, now.Add(test.after))
			if err != nil || stable != test.stable {
				t.Fatalf("stable = %t, %v; want %t", stable, err, test.stable)
			}
		})
	}
}

func TestRepeatedStartWithoutItsOpenEndedFlagIsAConflict(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, "open-ended-conflict-subject")
	defer db.Close()
	deviceID := "device-0001"
	command := openEndedStart(deviceID, now)
	for _, want := range []string{"applied", "applied"} {
		result, err := userStore.Sync(ctx, db, userID, SyncRequest{DeviceID: deviceID, Commands: []timer.Command{command}}, now)
		if err != nil || result.Acknowledgements[0].Outcome != want {
			t.Fatalf("replay = %#v, %v; want %s", result.Acknowledgements, err, want)
		}
	}
	command.OpenEnded = false
	result, err := userStore.Sync(ctx, db, userID, SyncRequest{DeviceID: deviceID, Commands: []timer.Command{command}}, now)
	if err != nil || result.Acknowledgements[0].Outcome != "rejected" {
		t.Fatalf("changed payload = %#v, %v; want rejected", result.Acknowledgements, err)
	}
}
