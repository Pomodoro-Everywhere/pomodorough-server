package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"
)

const (
	archiveTestUser   = "77777777777777777777777777777777"
	archiveTestDevice = "device-archive-1"
)

type archiveFixture struct {
	t     *testing.T
	store *Store
	now   time.Time
}

func newArchiveFixture(t *testing.T) *archiveFixture {
	t.Helper()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db, err := userStore.OpenUser(context.Background(), archiveTestUser)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return &archiveFixture{t: t, store: userStore, now: time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)}
}

func (f *archiveFixture) event(id string, originSeq int64) SyncV2Event {
	return SyncV2Event{
		ID: id, DeviceID: archiveTestDevice, OriginSeq: originSeq, AtMs: f.now.UnixMilli() + originSeq,
		Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`),
	}
}

func (f *archiveFixture) sync(request SyncV2Request) SyncV2Result {
	f.t.Helper()
	request.DeviceID = archiveTestDevice
	result, err := f.store.SyncV2ForGeneration(context.Background(), archiveTestUser, 1, request, f.now)
	if err != nil {
		f.t.Fatalf("sync: %v", err)
	}
	return result
}

func (f *archiveFixture) reset(push ...SyncV2Event) (SyncV2Result, error) {
	return f.store.ResetSyncV2ForGeneration(context.Background(), archiveTestUser, 1,
		SyncV2ResetRequest{DeviceID: archiveTestDevice, Push: push}, f.now)
}

func (f *archiveFixture) mustReset(push ...SyncV2Event) SyncV2Result {
	f.t.Helper()
	result, err := f.reset(push...)
	if err != nil {
		f.t.Fatalf("reset: %v", err)
	}
	return result
}

func (f *archiveFixture) restore(archived, expected int64) (SyncV2Result, error) {
	return f.store.RestoreSyncV2ForGeneration(context.Background(), archiveTestUser, 1, SyncV2RestoreRequest{
		DeviceID: archiveTestDevice, ArchivedLogEpoch: archived, ExpectedLogEpoch: expected,
	}, f.now)
}

func (f *archiveFixture) archivedEpochs() []int64 {
	f.t.Helper()
	archives, err := f.store.SyncV2ArchivesForGeneration(context.Background(), archiveTestUser, 1, f.now)
	if err != nil {
		f.t.Fatalf("archives: %v", err)
	}
	epochs := []int64{}
	for _, archive := range archives {
		epochs = append(epochs, archive.LogEpoch)
	}
	return epochs
}

func eventIDs(events []SyncV2Event) []string {
	ids := []string{}
	for _, event := range events {
		ids = append(ids, event.ID)
	}
	return ids
}

func TestSyncV2RestoreBringsBackACompactedLog(t *testing.T) {
	f := newArchiveFixture(t)
	f.sync(SyncV2Request{Push: []SyncV2Event{f.event("old-1", 1), f.event("old-2", 2), f.event("old-3", 3)}})
	if _, err := f.store.CompactSyncV2ForGeneration(context.Background(), archiveTestUser, 1, f.now.Add(time.Minute),
		CompactionPolicy{TriggerRowCount: 2, MinTailEvents: 1, MaxUncompactedRows: 2, ActiveDeviceWindow: time.Hour}); err != nil {
		t.Fatal(err)
	}
	before := f.sync(SyncV2Request{ExpectedLogEpoch: 1})
	if before.Snapshot == nil || len(before.Events) == 0 {
		t.Fatalf("fixture needs a snapshot and a tail: %+v", before)
	}
	f.mustReset(f.event("fresh-1", 1))

	restored, err := f.restore(1, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !restored.Reset || restored.LogEpoch != 3 || restored.OriginHead != 3 || restored.HeadSeq != before.HeadSeq ||
		restored.BaseSeq != before.BaseSeq || string(restored.Snapshot) != string(before.Snapshot) ||
		!reflect.DeepEqual(restored.Events, before.Events) {
		t.Fatalf("restored log differs\nbefore: %+v\nafter: %+v", before, restored)
	}
	// The compacted receipt survives, so a late retry is still a proven duplicate.
	next := f.sync(SyncV2Request{ExpectedLogEpoch: 3, AfterSeq: restored.HeadSeq,
		Push: []SyncV2Event{f.event("old-1", 1), f.event("new-4", 4)}})
	if next.Acks[0].Status != "duplicate" || next.Acks[1].Status != "accepted" || next.HeadSeq <= 4 {
		t.Fatalf("sync after restore: %+v", next)
	}
}

func TestSyncV2RestoreCanBeUndone(t *testing.T) {
	f := newArchiveFixture(t)
	f.sync(SyncV2Request{Push: []SyncV2Event{f.event("old-1", 1)}})
	f.mustReset(f.event("fresh-1", 1))
	if _, err := f.restore(1, 2); err != nil {
		t.Fatal(err)
	}
	if got := f.archivedEpochs(); !reflect.DeepEqual(got, []int64{2}) {
		t.Fatalf("archives after restore = %v", got)
	}
	undone, err := f.restore(2, 3)
	if err != nil || undone.LogEpoch != 4 || !reflect.DeepEqual(eventIDs(undone.Events), []string{"fresh-1"}) {
		t.Fatalf("undo restore: %+v, %v", undone, err)
	}
}

func TestSyncV2RestoreRefusesWithoutChangingTheLog(t *testing.T) {
	f := newArchiveFixture(t)
	f.sync(SyncV2Request{Push: []SyncV2Event{f.event("old-1", 1)}})
	f.mustReset(f.event("fresh-1", 1))
	for _, test := range []struct {
		name               string
		archived, expected int64
		want               error
	}{
		{"stale epoch", 1, 1, ErrSyncV2EpochMismatch},
		{"no expected epoch", 1, 0, ErrInvalidSyncV2Request},
		{"unknown archive", 9, 2, ErrSyncV2ArchiveNotFound},
		{"current log", 2, 2, ErrSyncV2ArchiveNotFound},
		{"no archive named", 0, 2, ErrInvalidSyncV2Request},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, err := f.restore(test.archived, test.expected); !errors.Is(err, test.want) {
				t.Fatalf("error = %v, want %v", err, test.want)
			}
			page := f.sync(SyncV2Request{ExpectedLogEpoch: 2})
			if page.Reset || !reflect.DeepEqual(eventIDs(page.Events), []string{"fresh-1"}) {
				t.Fatalf("log changed: %+v", page)
			}
			if got := f.archivedEpochs(); !reflect.DeepEqual(got, []int64{1}) {
				t.Fatalf("archives changed: %v", got)
			}
		})
	}
}

func TestSyncV2ResetLoopKeepsTheFirstArchive(t *testing.T) {
	f := newArchiveFixture(t)
	f.sync(SyncV2Request{Push: []SyncV2Event{f.event("old-1", 1)}})
	for i := range maxSyncArchives {
		f.mustReset(f.event(fmt.Sprintf("loop-%d", i), 1))
	}
	if _, err := f.reset(f.event("loop-last", 1)); !errors.Is(err, ErrSyncV2ArchiveLimit) {
		t.Fatalf("reset past the limit = %v", err)
	}
	restored, err := f.restore(1, int64(maxSyncArchives)+1)
	if err != nil || !reflect.DeepEqual(eventIDs(restored.Events), []string{"old-1"}) {
		t.Fatalf("restore from a full archive: %+v, %v", restored, err)
	}
}

func TestSyncV2ResetOfAnEmptyLogKeepsNoArchive(t *testing.T) {
	f := newArchiveFixture(t)
	f.mustReset()
	f.mustReset(f.event("fresh-1", 1))
	if got := f.archivedEpochs(); len(got) != 0 {
		t.Fatalf("archives of an empty log = %v", got)
	}
}

func TestSyncV2ArchivesExpire(t *testing.T) {
	f := newArchiveFixture(t)
	f.sync(SyncV2Request{Push: []SyncV2Event{f.event("old-1", 1)}})
	f.mustReset(f.event("fresh-1", 1))
	archivedAt := f.now
	f.now = archivedAt.Add(syncArchiveRetention - time.Millisecond)
	if got := f.archivedEpochs(); !reflect.DeepEqual(got, []int64{1}) {
		t.Fatalf("archives before expiry = %v", got)
	}
	f.now = archivedAt.Add(syncArchiveRetention)
	if got := f.archivedEpochs(); len(got) != 0 {
		t.Fatalf("archives after expiry = %v", got)
	}
	if _, err := f.restore(1, 2); !errors.Is(err, ErrSyncV2ArchiveNotFound) {
		t.Fatalf("restore after expiry = %v", err)
	}
	f.sync(SyncV2Request{ExpectedLogEpoch: 2, Push: []SyncV2Event{f.event("fresh-2", 2)}})
	db, err := f.store.OpenUser(context.Background(), archiveTestUser)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var rows int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM sync_log_archives) + (SELECT COUNT(*) FROM sync_archived_events)`).
		Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("expired rows left = %d, %v", rows, err)
	}
}
