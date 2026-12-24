package store

import (
	"context"
	"database/sql"
	"sync"
	"testing"
)

// The v9 canonical head backfill reads account_state and the HLC columns of
// every operation table. Every real database has had account_state with its
// singleton row since v1, and every operation table carried HLC columns from
// its creation, so minimal legacy fixtures add these.
const (
	legacyAccountStateTable = `CREATE TABLE account_state (
	singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
	revision INTEGER NOT NULL,
	current_timer_id TEXT
) STRICT`
	legacyAccountStateRow          = `INSERT INTO account_state(singleton, revision, current_timer_id) VALUES (1, 0, NULL)`
	legacyTimerCommandsTable       = `CREATE TABLE timer_commands (id TEXT PRIMARY KEY, hlc_wall_ms INTEGER NOT NULL DEFAULT 0, hlc_counter INTEGER NOT NULL DEFAULT 0)`
	legacyTimerSessionsTable       = `CREATE TABLE timer_sessions (timer_id TEXT PRIMARY KEY)`
	legacyDurationOperationsTable  = `CREATE TABLE duration_operations (id TEXT PRIMARY KEY, hlc_wall_ms INTEGER NOT NULL DEFAULT 0, hlc_counter INTEGER NOT NULL DEFAULT 0)`
	legacyAutoStartOperationsTable = `CREATE TABLE auto_start_operations (id TEXT PRIMARY KEY, hlc_wall_ms INTEGER NOT NULL DEFAULT 0, hlc_counter INTEGER NOT NULL DEFAULT 0)`
)

func TestMigrateVersionOneAddsTaskSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		legacyAccountStateTable,
		legacyAccountStateRow,
		legacyTimerCommandsTable,
		legacyTimerSessionsTable,
		`PRAGMA user_version = 1`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`SELECT task_id FROM timer_commands LIMIT 0`,
		`SELECT task_id FROM timer_sessions LIMIT 0`,
		`SELECT id FROM task_operations LIMIT 0`,
		`SELECT task_id, done, edit_id, updated_at_ms FROM task_completions LIMIT 0`,
		`SELECT open_ended FROM timer_commands LIMIT 0`,
		`SELECT open_ended FROM timer_sessions LIMIT 0`,
		`SELECT task_id, day, rank, estimate, edit_id, updated_at_ms FROM task_plans LIMIT 0`,
		`SELECT id FROM duration_operations LIMIT 0`,
		`SELECT id FROM selected_task_operations LIMIT 0`,
		`SELECT generation FROM account_metadata WHERE singleton = 1`,
	} {
		rows, err := db.QueryContext(ctx, query)
		if err != nil {
			t.Fatalf("migration query %q failed: %v", query, err)
		}
		rows.Close()
	}
	var version int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil || version != schemaVersion {
		t.Fatalf("schema version = %d, %v; want %d", version, err, schemaVersion)
	}
}

// legacyTaskOperationsTable is task_operations as schema v2 to v7 created it.
// The v8 rebuild copies every real column, so legacy fixtures that predate v8
// use the real columns rather than a minimal stand-in.
const legacyTaskOperationsTable = `CREATE TABLE task_operations (
	id TEXT PRIMARY KEY,
	device_id TEXT NOT NULL,
	task_id TEXT NOT NULL,
	operation_type TEXT NOT NULL CHECK (operation_type IN ('upsert', 'delete')),
	title TEXT NOT NULL,
	occurred_at TEXT NOT NULL,
	occurred_at_ms INTEGER NOT NULL,
	hlc_wall_ms INTEGER NOT NULL,
	hlc_counter INTEGER NOT NULL
) STRICT`

func TestMigrateVersionTwoAddsDurationSchemaWithoutRecreatingTasks(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		legacyTaskOperationsTable,
		`INSERT INTO task_operations(id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
		VALUES ('task-operation-0001', 'device-0001', 'task-0001', 'upsert', 'Preserved', '2026-07-15T10:00:00Z', 1784109600000, 1784109600000, 0)`,
		legacyAccountStateTable,
		legacyAccountStateRow,
		legacyTimerCommandsTable,
		legacyTimerSessionsTable,
		`PRAGMA user_version = 2`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	var title string
	if err := db.QueryRowContext(ctx, `SELECT title FROM task_operations WHERE id = 'task-operation-0001'`).Scan(&title); err != nil || title != "Preserved" {
		t.Fatalf("existing task operation = %q, %v", title, err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO duration_operations(
		id, device_id, phase, duration_ms, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
	) VALUES ('duration-operation-0001', 'device-0001', 'focus', 1500000, '2026-07-15T10:00:00Z', 1784109600000, 1784109600000, 0)`); err != nil {
		t.Fatalf("insert migrated duration operation: %v", err)
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM duration_operations WHERE id = 'duration-operation-0001'`); err == nil {
		t.Fatal("migrated duration operation was deletable")
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO duration_operations(
		id, device_id, phase, duration_ms, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
	) VALUES ('duration-operation-0002', 'device-0001', 'focus', 60001, '2026-07-15T10:00:00Z', 1784109600000, 0, 0)`); err == nil {
		t.Fatal("migrated duration schema accepted partial-minute duration")
	}
	var indexSQL string
	if err := db.QueryRowContext(ctx, `SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'duration_operations_order_idx'`).Scan(&indexSQL); err != nil {
		t.Fatal(err)
	}
	if indexSQL != "CREATE INDEX duration_operations_order_idx ON duration_operations(phase, hlc_wall_ms, hlc_counter, device_id, id)" {
		t.Fatalf("duration order index = %q", indexSQL)
	}
	var version int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil || version != schemaVersion {
		t.Fatalf("schema version = %d, %v; want %d", version, err, schemaVersion)
	}
}

func TestMigrateVersionThreeAddsBootstrapSchemaAndScopedDeleteBypass(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		legacyAccountStateTable,
		legacyAccountStateRow,
		legacyTimerCommandsTable,
		legacyTimerSessionsTable,
		legacyTaskOperationsTable,
		legacyDurationOperationsTable,
		`CREATE TRIGGER timer_commands_no_delete BEFORE DELETE ON timer_commands BEGIN SELECT RAISE(ABORT, 'timer commands are immutable'); END`,
		`CREATE TRIGGER task_operations_no_delete BEFORE DELETE ON task_operations BEGIN SELECT RAISE(ABORT, 'task operations are immutable'); END`,
		`CREATE TRIGGER duration_operations_no_delete BEFORE DELETE ON duration_operations BEGIN SELECT RAISE(ABORT, 'duration operations are immutable'); END`,
		`PRAGMA user_version = 3`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`SELECT name FROM maintenance_flags LIMIT 0`,
		`SELECT request_id, payload_hash, response_json FROM bootstrap_resolutions LIMIT 0`,
	} {
		rows, err := db.QueryContext(ctx, query)
		if err != nil {
			t.Fatalf("migration query %q failed: %v", query, err)
		}
		rows.Close()
	}
	inserts := map[string]string{
		"timer_commands": `INSERT INTO timer_commands(id) VALUES ('operation-0001')`,
		"task_operations": `INSERT INTO task_operations(id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			VALUES ('operation-0001', 'device-0001', 'task-0001', 'upsert', 'Kept', '2026-07-15T10:00:00Z', 1784109600000, 1784109600000, 0)`,
		"duration_operations": `INSERT INTO duration_operations(id) VALUES ('operation-0001')`,
	}
	for _, table := range []string{"timer_commands", "task_operations", "duration_operations"} {
		if _, err := db.ExecContext(ctx, inserts[table]); err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(ctx, `DELETE FROM `+table); err == nil {
			t.Fatalf("%s became deletable after migration", table)
		}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO maintenance_flags(name) VALUES ('bootstrap_replace')`); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"timer_commands", "task_operations", "duration_operations"} {
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+table); err != nil {
			t.Fatalf("scoped delete from %s failed: %v", table, err)
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM maintenance_flags`); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var flags int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM maintenance_flags`).Scan(&flags); err != nil || flags != 0 {
		t.Fatalf("maintenance flags = %d, %v", flags, err)
	}
}

func TestMigrateVersionFourAddsImmutableAutoStartSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		`CREATE TABLE maintenance_flags (name TEXT PRIMARY KEY CHECK (name = 'bootstrap_replace')) STRICT`,
		legacyTaskOperationsTable,
		legacyAccountStateTable,
		legacyAccountStateRow,
		legacyTimerCommandsTable,
		legacyTimerSessionsTable,
		legacyDurationOperationsTable,
		`PRAGMA user_version = 4`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO auto_start_operations(id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
		VALUES ('auto-start-operation-0001', 'device-0001', 1, '2026-07-15T10:00:00Z', 1784109600000, 1784109600000, 0)`
	if _, err := db.ExecContext(ctx, insert); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE auto_start_operations SET enabled = 0`); err == nil {
		t.Fatal("migrated auto-start operation was mutable")
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM auto_start_operations`); err == nil {
		t.Fatal("migrated auto-start operation was deletable")
	}
	for _, invalid := range []string{
		`INSERT INTO auto_start_operations(id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter) VALUES ('auto-start-invalid-enabled', 'device-0001', 2, '2026-07-15T10:00:00Z', 0, 0, 0)`,
		`INSERT INTO auto_start_operations(id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter) VALUES ('auto-start-invalid-clock', 'device-0001', 0, '2026-07-15T10:00:00Z', 0, -1, 0)`,
	} {
		if _, err := db.ExecContext(ctx, invalid); err == nil {
			t.Fatalf("auto-start schema accepted invalid statement %q", invalid)
		}
	}
	var indexSQL string
	if err := db.QueryRowContext(ctx, `SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'auto_start_operations_order_idx'`).Scan(&indexSQL); err != nil {
		t.Fatal(err)
	}
	if indexSQL != "CREATE INDEX auto_start_operations_order_idx ON auto_start_operations(hlc_wall_ms, hlc_counter, device_id, id)" {
		t.Fatalf("auto-start order index = %q", indexSQL)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO maintenance_flags(name) VALUES ('bootstrap_replace')`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM auto_start_operations`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM maintenance_flags`); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func TestMigrateVersionFourRollsBackPartialAutoStartSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		`CREATE TABLE maintenance_flags (name TEXT PRIMARY KEY CHECK (name = 'bootstrap_replace')) STRICT`,
		`CREATE TABLE index_owner (id INTEGER PRIMARY KEY) STRICT`,
		`CREATE INDEX auto_start_operations_order_idx ON index_owner(id)`,
		`PRAGMA user_version = 4`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err == nil {
		t.Fatal("migration with conflicting index succeeded")
	}
	var version, tableCount int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'auto_start_operations'`).Scan(&tableCount); err != nil {
		t.Fatal(err)
	}
	if version != 4 || tableCount != 0 {
		t.Fatalf("failed migration leaked version=%d tableCount=%d", version, tableCount)
	}
}

func TestMigrateVersionFiveAddsImmutableNullableSelectedTaskSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		`CREATE TABLE maintenance_flags (name TEXT PRIMARY KEY CHECK (name = 'bootstrap_replace')) STRICT`,
		legacyTaskOperationsTable,
		legacyAccountStateTable,
		legacyAccountStateRow,
		legacyTimerCommandsTable,
		legacyTimerSessionsTable,
		legacyDurationOperationsTable,
		legacyAutoStartOperationsTable,
		`PRAGMA user_version = 5`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO selected_task_operations(id, device_id, task_id, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
		VALUES ('selected-task-operation-0001', 'device-0001', NULL, '2026-07-15T10:00:00Z', 1784109600000, 1784109600000, 0)`
	if _, err := db.ExecContext(ctx, insert); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE selected_task_operations SET task_id = 'task-0001'`); err == nil {
		t.Fatal("migrated selected-task operation was mutable")
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM selected_task_operations`); err == nil {
		t.Fatal("migrated selected-task operation was deletable")
	}
	for _, invalid := range []string{
		`INSERT INTO selected_task_operations(id, device_id, task_id, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter) VALUES ('selected-task-invalid-id', 'device-0001', 'short', '2026-07-15T10:00:00Z', 0, 0, 0)`,
		`INSERT INTO selected_task_operations(id, device_id, task_id, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter) VALUES ('selected-task-invalid-clock', 'device-0001', NULL, '2026-07-15T10:00:00Z', 0, -1, 0)`,
	} {
		if _, err := db.ExecContext(ctx, invalid); err == nil {
			t.Fatalf("selected-task schema accepted invalid statement %q", invalid)
		}
	}
	var indexSQL string
	if err := db.QueryRowContext(ctx, `SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'selected_task_operations_order_idx'`).Scan(&indexSQL); err != nil {
		t.Fatal(err)
	}
	if indexSQL != "CREATE INDEX selected_task_operations_order_idx ON selected_task_operations(hlc_wall_ms, hlc_counter, device_id, id)" {
		t.Fatalf("selected-task order index = %q", indexSQL)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO maintenance_flags(name) VALUES ('bootstrap_replace')`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM selected_task_operations`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM maintenance_flags`); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func TestMigrateVersionFiveRollsBackPartialSelectedTaskSchema(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := sql.Open("sqlite", "file:"+t.TempDir()+"/legacy.sqlite")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{
		`CREATE TABLE maintenance_flags (name TEXT PRIMARY KEY CHECK (name = 'bootstrap_replace')) STRICT`,
		`CREATE TABLE index_owner (id INTEGER PRIMARY KEY) STRICT`,
		`CREATE INDEX selected_task_operations_order_idx ON index_owner(id)`,
		`PRAGMA user_version = 5`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrate(ctx, db); err == nil {
		t.Fatal("migration with conflicting selected-task index succeeded")
	}
	var version, tableCount int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'selected_task_operations'`).Scan(&tableCount); err != nil {
		t.Fatal(err)
	}
	if version != 5 || tableCount != 0 {
		t.Fatalf("failed migration leaked version=%d tableCount=%d", version, tableCount)
	}
}

func TestConcurrentMigrationsSerializeSchemaOwnership(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := t.TempDir() + "/legacy.sqlite"
	setup, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		legacyTaskOperationsTable,
		legacyAccountStateTable,
		legacyAccountStateRow,
		legacyTimerCommandsTable,
		legacyTimerSessionsTable,
		`PRAGMA user_version = 2`,
	} {
		if _, err := setup.ExecContext(ctx, statement); err != nil {
			setup.Close()
			t.Fatal(err)
		}
	}
	if err := setup.Close(); err != nil {
		t.Fatal(err)
	}

	const workers = 8
	start := make(chan struct{})
	errors := make(chan error, workers)
	var wait sync.WaitGroup
	for range workers {
		db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)")
		if err != nil {
			t.Fatal(err)
		}
		db.SetMaxOpenConns(1)
		wait.Add(1)
		go func() {
			defer wait.Done()
			defer db.Close()
			<-start
			errors <- migrate(ctx, db)
		}()
	}
	close(start)
	wait.Wait()
	close(errors)
	for err := range errors {
		if err != nil {
			t.Fatalf("concurrent migration failed: %v", err)
		}
	}

	verify, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer verify.Close()
	var version int
	if err := verify.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil || version != schemaVersion {
		t.Fatalf("schema version = %d, %v; want %d", version, err, schemaVersion)
	}
	rows, err := verify.QueryContext(ctx, `SELECT id FROM duration_operations LIMIT 0`)
	if err != nil {
		t.Fatalf("duration schema unavailable after concurrent migration: %v", err)
	}
	rows.Close()
}
