package store

import (
	"context"
	"database/sql"
	"encoding/hex"
	"testing"
	"time"

	"pomodorough/internal/timer"
)

// openVersionTenDatabase builds an empty account exactly as schema 10 left it.
func openVersionTenDatabase(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/v10.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	statements := append([]string(nil), initialSchemaStatements...)
	for _, migration := range incrementalMigrations {
		if migration.version <= 10 {
			statements = append(statements, migration.statements...)
		}
	}
	for _, statement := range append(statements, `PRAGMA user_version = 10`) {
		if _, err := db.ExecContext(context.Background(), statement); err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func TestSchemaVersionIsTheNewestMigration(t *testing.T) {
	t.Parallel()
	newest := incrementalMigrations[len(incrementalMigrations)-1].version
	if schemaVersion != newest {
		t.Fatalf("schemaVersion = %d, newest migration = %d", schemaVersion, newest)
	}
}

func TestMigrateVersionTenAddsOpenEndedFocusAndTaskPlans(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openVersionTenDatabase(t)
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`SELECT open_ended FROM timer_commands LIMIT 0`,
		`SELECT open_ended FROM timer_sessions LIMIT 0`,
		`SELECT task_id, day, rank, estimate, edit_id, updated_at_ms FROM task_plans LIMIT 0`,
	} {
		if _, err := db.ExecContext(ctx, query); err != nil {
			t.Errorf("after upgrade %q: %v", query, err)
		}
	}
	version, err := readSchemaVersion(ctx, db)
	if err != nil || version != schemaVersion {
		t.Fatalf("schema version = %d, %v; want %d", version, err, schemaVersion)
	}
}

func upgradeBootstrapRequest() BootstrapResolutionRequest {
	occurredAt := time.Date(2026, time.July, 15, 10, 0, 0, 0, time.UTC)
	return BootstrapResolutionRequest{
		DeviceID: "device-0001", ExpectedRevision: 3, Strategy: "merge",
		Commands: []timer.Command{{
			ID: "command-0001", DeviceSequence: 1, TimerID: "timer-0001", TaskID: "task-0001",
			Type: "start", Phase: "focus", PlannedDurationMs: 1_500_000,
			OccurredAt: occurredAt, HLCWallMs: occurredAt.UnixMilli(),
		}},
	}
}

// The expected digests come from the release before open-ended focus. A device
// that retries a bootstrap request across the upgrade must match them.
func TestBootstrapPayloadHashesSurviveOpenEndedFocusUpgrade(t *testing.T) {
	t.Parallel()
	request := upgradeBootstrapRequest()
	for _, hash := range []struct {
		name string
		of   func(BootstrapResolutionRequest) ([32]byte, error)
		want string
	}{
		{"current", bootstrapPayloadHash, "36eadc63d0a7e6c946ca86eab235a83759447fe78ee2c5f31071b563b92a6c07"},
		{"previous", previousBootstrapPayloadHash, "fcec063802bcfe7ea4f6b992942397535e423cca8c08c813ad27693f0fac6f71"},
		{"legacy", legacyBootstrapPayloadHash, "ab4d9fbd958be6e829244f8c8af1062f315c30efed2631e62bcf1f43bc940cc1"},
	} {
		digest, err := hash.of(request)
		if err != nil {
			t.Fatal(err)
		}
		if got := hex.EncodeToString(digest[:]); got != hash.want {
			t.Errorf("%s hash = %s, want %s", hash.name, got, hash.want)
		}
	}
}

func TestBootstrapPayloadHashSeparatesOpenEndedFocus(t *testing.T) {
	t.Parallel()
	planned, err := bootstrapPayloadHash(upgradeBootstrapRequest())
	if err != nil {
		t.Fatal(err)
	}
	request := upgradeBootstrapRequest()
	request.Commands[0].OpenEnded = true
	openEnded, err := bootstrapPayloadHash(request)
	if err != nil {
		t.Fatal(err)
	}
	if planned == openEnded {
		t.Fatalf("open-ended focus hashed like a planned one: %x", planned)
	}
}
