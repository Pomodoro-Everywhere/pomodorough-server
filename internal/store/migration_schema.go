package store

type schemaMigration struct {
	version    int
	statements []string
}

var initialSchemaStatements = []string{
	`CREATE TABLE profile (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		user_id TEXT NOT NULL UNIQUE,
		issuer TEXT NOT NULL,
		subject TEXT NOT NULL,
		email TEXT NOT NULL,
		email_verified INTEGER NOT NULL CHECK (email_verified IN (0, 1)),
		name TEXT NOT NULL,
		avatar_url TEXT NOT NULL,
		updated_at_ms INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE devices (
		id TEXT PRIMARY KEY,
		platform TEXT NOT NULL,
		created_at_ms INTEGER NOT NULL,
		last_seen_at_ms INTEGER NOT NULL,
		revoked_at_ms INTEGER
	) STRICT`,
	`CREATE TABLE auth_sessions (
		id TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('web', 'native')),
		device_id TEXT,
		platform TEXT NOT NULL,
		csrf_hash BLOB,
		created_at_ms INTEGER NOT NULL,
		expires_at_ms INTEGER NOT NULL,
		revoked_at_ms INTEGER,
		reuse_detected_at_ms INTEGER
	) STRICT`,
	`CREATE INDEX auth_sessions_device_idx ON auth_sessions(device_id)`,
	`CREATE TABLE auth_tokens (
		token_hash BLOB PRIMARY KEY CHECK (length(token_hash) = 32),
		session_id TEXT NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
		kind TEXT NOT NULL CHECK (kind IN ('web', 'access', 'refresh')),
		created_at_ms INTEGER NOT NULL,
		expires_at_ms INTEGER NOT NULL,
		used_at_ms INTEGER,
		revoked_at_ms INTEGER
	) STRICT`,
	`CREATE INDEX auth_tokens_session_idx ON auth_tokens(session_id)`,
	`CREATE TABLE timer_commands (
		id TEXT PRIMARY KEY,
		device_id TEXT NOT NULL,
		device_sequence INTEGER NOT NULL CHECK (device_sequence > 0),
		timer_id TEXT NOT NULL,
		task_id TEXT,
		command_type TEXT NOT NULL,
		phase TEXT NOT NULL,
		planned_duration_ms INTEGER NOT NULL,
		occurred_at TEXT NOT NULL,
		occurred_at_ms INTEGER NOT NULL,
		hlc_wall_ms INTEGER NOT NULL,
		hlc_counter INTEGER NOT NULL,
		observed_elapsed_ms INTEGER NOT NULL,
		UNIQUE(device_id, device_sequence)
	) STRICT`,
	`CREATE INDEX timer_commands_order_idx ON timer_commands(hlc_wall_ms, hlc_counter, device_id, id)`,
	`CREATE TRIGGER timer_commands_no_update BEFORE UPDATE ON timer_commands
	BEGIN SELECT RAISE(ABORT, 'timer commands are immutable'); END`,
	`CREATE TRIGGER timer_commands_no_delete BEFORE DELETE ON timer_commands
	BEGIN SELECT RAISE(ABORT, 'timer commands are immutable'); END`,
	`CREATE TABLE command_outcomes (
		command_id TEXT PRIMARY KEY REFERENCES timer_commands(id) ON DELETE CASCADE,
		outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'ignored', 'rejected')),
		reason TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE account_state (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		revision INTEGER NOT NULL,
		current_timer_id TEXT
	) STRICT`,
	`INSERT INTO account_state(singleton, revision, current_timer_id) VALUES (1, 0, NULL)`,
	`CREATE TABLE timer_sessions (
		timer_id TEXT PRIMARY KEY,
		task_id TEXT,
		phase TEXT NOT NULL,
		status TEXT NOT NULL,
		planned_duration_ms INTEGER NOT NULL,
		elapsed_at_anchor_ms INTEGER NOT NULL,
		anchor_at_ms INTEGER NOT NULL,
		started_at_ms INTEGER NOT NULL,
		ended_at_ms INTEGER,
		last_command_id TEXT NOT NULL,
		terminal_command_id TEXT,
		superseded_by_timer_id TEXT
	) STRICT`,
}

var taskLinkStatements = []string{
	`ALTER TABLE timer_commands ADD COLUMN task_id TEXT`,
	`ALTER TABLE timer_sessions ADD COLUMN task_id TEXT`,
}

var incrementalMigrations = []schemaMigration{
	{version: 2, statements: []string{
		`CREATE TABLE task_operations (
			id TEXT PRIMARY KEY,
			device_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			operation_type TEXT NOT NULL CHECK (operation_type IN ('upsert', 'delete')),
			title TEXT NOT NULL,
			occurred_at TEXT NOT NULL,
			occurred_at_ms INTEGER NOT NULL,
			hlc_wall_ms INTEGER NOT NULL,
			hlc_counter INTEGER NOT NULL
		) STRICT`,
		`CREATE INDEX task_operations_order_idx ON task_operations(task_id, hlc_wall_ms, hlc_counter, device_id, id)`,
		`CREATE TRIGGER task_operations_no_update BEFORE UPDATE ON task_operations
		BEGIN SELECT RAISE(ABORT, 'task operations are immutable'); END`,
		`CREATE TRIGGER task_operations_no_delete BEFORE DELETE ON task_operations
		BEGIN SELECT RAISE(ABORT, 'task operations are immutable'); END`,
	}},
	{version: 3, statements: []string{
		`CREATE TABLE duration_operations (
			id TEXT PRIMARY KEY,
			device_id TEXT NOT NULL,
			phase TEXT NOT NULL CHECK (phase IN ('focus', 'short_break', 'long_break')),
			duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 60000 AND 10800000 AND duration_ms % 60000 = 0),
			occurred_at TEXT NOT NULL,
			occurred_at_ms INTEGER NOT NULL,
			hlc_wall_ms INTEGER NOT NULL CHECK (hlc_wall_ms >= 0),
			hlc_counter INTEGER NOT NULL CHECK (hlc_counter >= 0)
		) STRICT`,
		`CREATE INDEX duration_operations_order_idx ON duration_operations(phase, hlc_wall_ms, hlc_counter, device_id, id)`,
		`CREATE TRIGGER duration_operations_no_update BEFORE UPDATE ON duration_operations
		BEGIN SELECT RAISE(ABORT, 'duration operations are immutable'); END`,
		`CREATE TRIGGER duration_operations_no_delete BEFORE DELETE ON duration_operations
		BEGIN SELECT RAISE(ABORT, 'duration operations are immutable'); END`,
	}},
	{version: 4, statements: []string{
		`CREATE TABLE maintenance_flags (
			name TEXT PRIMARY KEY CHECK (name = 'bootstrap_replace')
		) STRICT`,
		`CREATE TABLE bootstrap_resolutions (
			request_id TEXT PRIMARY KEY,
			payload_hash BLOB NOT NULL CHECK (length(payload_hash) = 32),
			response_json TEXT NOT NULL CHECK (json_valid(response_json)),
			created_at_ms INTEGER NOT NULL
		) STRICT`,
	}},
	{version: 5, statements: []string{
		`CREATE TABLE auto_start_operations (
			id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 8 AND 128),
			device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 8 AND 128),
			enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
			occurred_at TEXT NOT NULL,
			occurred_at_ms INTEGER NOT NULL,
			hlc_wall_ms INTEGER NOT NULL CHECK (hlc_wall_ms >= 0),
			hlc_counter INTEGER NOT NULL CHECK (hlc_counter >= 0)
		) STRICT`,
		`CREATE INDEX auto_start_operations_order_idx ON auto_start_operations(hlc_wall_ms, hlc_counter, device_id, id)`,
		`CREATE TRIGGER auto_start_operations_no_update BEFORE UPDATE ON auto_start_operations
		BEGIN SELECT RAISE(ABORT, 'auto-start operations are immutable'); END`,
	}},
	{version: 6, statements: []string{
		`CREATE TABLE selected_task_operations (
			id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 8 AND 128),
			device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 8 AND 128),
			task_id TEXT CHECK (task_id IS NULL OR length(task_id) BETWEEN 8 AND 128),
			occurred_at TEXT NOT NULL,
			occurred_at_ms INTEGER NOT NULL,
			hlc_wall_ms INTEGER NOT NULL CHECK (hlc_wall_ms >= 0),
			hlc_counter INTEGER NOT NULL CHECK (hlc_counter >= 0)
		) STRICT`,
		`CREATE INDEX selected_task_operations_order_idx ON selected_task_operations(hlc_wall_ms, hlc_counter, device_id, id)`,
		`CREATE TRIGGER selected_task_operations_no_update BEFORE UPDATE ON selected_task_operations
		BEGIN SELECT RAISE(ABORT, 'selected-task operations are immutable'); END`,
	}},
	{version: 7, statements: []string{
		`CREATE TABLE account_metadata (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			generation INTEGER NOT NULL CHECK (generation > 0 AND generation <= 9007199254740991)
		) STRICT`,
		`INSERT INTO account_metadata(singleton, generation) VALUES (1, 1)`,
	}},
	{version: 8, statements: taskOperationRenameStatements()},
	{version: 9, statements: canonicalHLCHeadStatements()},
	{version: 10, statements: []string{
		`CREATE TABLE task_completions (
            task_id TEXT PRIMARY KEY,
            done INTEGER NOT NULL CHECK (done IN (0, 1)),
            edit_id TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms BETWEEN 0 AND 9007199254740991)
        ) STRICT`,
	}},
	{version: 11, statements: dayStatements()},
	{version: 12, statements: syncEventLogStatements()},
	{version: 13, statements: []string{
		`ALTER TABLE sync_log_state ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (0, 1, 2))`,
		// Existing v2 traffic alongside legacy writes needs reconciliation before either side can advance.
		`UPDATE sync_log_state SET protocol = CASE WHEN (SELECT revision FROM account_state WHERE singleton=1) > 0 THEN 0 ELSE 2 END
		 WHERE EXISTS (SELECT 1 FROM sync_device_cursors) OR log_epoch > 1 OR compacted_seq > 0`,
	}},
	{version: 14, statements: syncV2ResilienceStatements()},
	{version: 15, statements: syncV2HistorySegmentStatements()},
	{version: 16, statements: webPushRegistrationStatements()},
	{version: 17, statements: syncV2ArchiveStatements()},
}

func syncV2HistorySegmentStatements() []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS sync_history_segments (
			segment_id TEXT PRIMARY KEY CHECK (length(segment_id) = 24),
			month TEXT NOT NULL CHECK (length(month) = 7),
			sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
			session_count INTEGER NOT NULL CHECK (session_count >= 1),
			min_ended_at_ms INTEGER NOT NULL CHECK (min_ended_at_ms BETWEEN 1 AND 9007199254740991),
			max_ended_at_ms INTEGER NOT NULL CHECK (max_ended_at_ms BETWEEN 1 AND 9007199254740991),
			body_json TEXT NOT NULL CHECK (length(body_json) >= 2)
		) STRICT`,
		`CREATE INDEX IF NOT EXISTS sync_history_segments_month_idx ON sync_history_segments(month, segment_id)`,
	}
}

func webPushRegistrationStatements() []string {
	return []string{
		`CREATE TABLE push_registrations_v16 (
			device_id TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 1 AND 128),
			platform TEXT NOT NULL CHECK (platform IN ('apns', 'fcm', 'webpush')),
			push_token TEXT NOT NULL CHECK (length(push_token) BETWEEN 16 AND 4096),
			sandbox INTEGER NOT NULL DEFAULT 0 CHECK (sandbox IN (0, 1)),
			updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms BETWEEN 1 AND 9007199254740991)
		) STRICT`,
		`INSERT INTO push_registrations_v16(device_id, platform, push_token, sandbox, updated_at_ms)
		 SELECT device_id, platform, push_token, sandbox, updated_at_ms FROM push_registrations`,
		`DROP TABLE push_registrations`,
		`ALTER TABLE push_registrations_v16 RENAME TO push_registrations`,
	}
}

func syncV2ResilienceStatements() []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS sync_compacted_receipts (
			seq INTEGER PRIMARY KEY,
			device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
			origin_seq INTEGER NOT NULL CHECK (origin_seq BETWEEN 1 AND 9007199254740991),
			event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
			payload_hash BLOB NOT NULL CHECK (length(payload_hash) = 32),
			UNIQUE(device_id, origin_seq)
		) STRICT`,
		`CREATE TABLE IF NOT EXISTS push_registrations (
			device_id TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 1 AND 128),
			platform TEXT NOT NULL CHECK (platform IN ('apns', 'fcm')),
			push_token TEXT NOT NULL CHECK (length(push_token) BETWEEN 16 AND 4096),
			sandbox INTEGER NOT NULL DEFAULT 0 CHECK (sandbox IN (0, 1)),
			updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms BETWEEN 1 AND 9007199254740991)
		) STRICT`,
	}
}

// syncV2ArchiveStatements add the logs that a reset or a restore replaced. The
// keys carry the epoch because a reset lets devices reuse origin sequences.
func syncV2ArchiveStatements() []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS sync_log_archives (
			log_epoch INTEGER PRIMARY KEY CHECK (log_epoch BETWEEN 1 AND 9007199254740991),
			archived_at_ms INTEGER NOT NULL CHECK (archived_at_ms BETWEEN 1 AND 9007199254740991),
			head_seq INTEGER NOT NULL CHECK (head_seq BETWEEN 1 AND 9007199254740991),
			compacted_seq INTEGER NOT NULL CHECK (compacted_seq BETWEEN 0 AND 9007199254740991),
			compacted_at_ms INTEGER NOT NULL CHECK (compacted_at_ms BETWEEN 0 AND 9007199254740991),
			snapshot_json TEXT
		) STRICT`,
		`CREATE TABLE IF NOT EXISTS sync_archived_events (
			log_epoch INTEGER NOT NULL REFERENCES sync_log_archives(log_epoch) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			origin_seq INTEGER NOT NULL,
			at_ms INTEGER NOT NULL,
			action_json TEXT NOT NULL,
			PRIMARY KEY (log_epoch, seq)
		) STRICT, WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS sync_archived_receipts (
			log_epoch INTEGER NOT NULL REFERENCES sync_log_archives(log_epoch) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			device_id TEXT NOT NULL,
			origin_seq INTEGER NOT NULL,
			event_id TEXT NOT NULL,
			payload_hash BLOB NOT NULL,
			PRIMARY KEY (log_epoch, seq)
		) STRICT, WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS sync_archived_history_segments (
			log_epoch INTEGER NOT NULL REFERENCES sync_log_archives(log_epoch) ON DELETE CASCADE,
			segment_id TEXT NOT NULL,
			month TEXT NOT NULL,
			sha256 TEXT NOT NULL,
			session_count INTEGER NOT NULL,
			min_ended_at_ms INTEGER NOT NULL,
			max_ended_at_ms INTEGER NOT NULL,
			body_json TEXT NOT NULL,
			PRIMARY KEY (log_epoch, segment_id)
		) STRICT, WITHOUT ROWID`,
	}
}

// canonicalHLCHeadStatements add the persisted canonical HLC head. Bootstrap
// replace_remote deletes operations, so the head cannot be recomputed from
// the retained rows without moving backwards. The backfill takes the maximum
// over every operation the database still holds, so the first response after
// the upgrade covers everything the server ordered before it.
func canonicalHLCHeadStatements() []string {
	return []string{
		`ALTER TABLE account_state ADD COLUMN canonical_hlc_wall_ms INTEGER NOT NULL DEFAULT 0
			CHECK (canonical_hlc_wall_ms BETWEEN 0 AND 9007199254740991)`,
		`ALTER TABLE account_state ADD COLUMN canonical_hlc_counter INTEGER NOT NULL DEFAULT 0
			CHECK (canonical_hlc_counter BETWEEN 0 AND 9007199254740991)`,
		`UPDATE account_state SET (canonical_hlc_wall_ms, canonical_hlc_counter) = (
			SELECT hlc_wall_ms, hlc_counter FROM (
				SELECT 0 AS hlc_wall_ms, 0 AS hlc_counter
				UNION ALL SELECT hlc_wall_ms, hlc_counter FROM timer_commands
				UNION ALL SELECT hlc_wall_ms, hlc_counter FROM task_operations
				UNION ALL SELECT hlc_wall_ms, hlc_counter FROM duration_operations
				UNION ALL SELECT hlc_wall_ms, hlc_counter FROM auto_start_operations
				UNION ALL SELECT hlc_wall_ms, hlc_counter FROM selected_task_operations
			) ORDER BY hlc_wall_ms DESC, hlc_counter DESC LIMIT 1
		) WHERE singleton = 1`,
	}
}

// taskOperationRenameStatements admits the Core 0.56.0 `rename` task
// operation. SQLite cannot change a CHECK constraint in place, so the table is
// rebuilt and renamed inside the migration transaction. DROP TABLE removes the
// old index and triggers, and its implicit row delete fires no trigger. The
// delete trigger comes from the same definition as
// replaceImmutableDeleteTriggers, so fresh and upgraded databases end with the
// same schema text.
func taskOperationRenameStatements() []string {
	return []string{
		`CREATE TABLE task_operations_v8 (
			id TEXT PRIMARY KEY,
			device_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			operation_type TEXT NOT NULL CHECK (operation_type IN ('upsert', 'delete', 'rename')),
			title TEXT NOT NULL,
			occurred_at TEXT NOT NULL,
			occurred_at_ms INTEGER NOT NULL,
			hlc_wall_ms INTEGER NOT NULL,
			hlc_counter INTEGER NOT NULL
		) STRICT`,
		`INSERT INTO task_operations_v8(
			id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
		) SELECT id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
		FROM task_operations`,
		`DROP TABLE task_operations`,
		`ALTER TABLE task_operations_v8 RENAME TO task_operations`,
		`CREATE INDEX task_operations_order_idx ON task_operations(task_id, hlc_wall_ms, hlc_counter, device_id, id)`,
		`CREATE TRIGGER task_operations_no_update BEFORE UPDATE ON task_operations
		BEGIN SELECT RAISE(ABORT, 'task operations are immutable'); END`,
		immutableDeleteTriggerStatement(taskOperationsImmutable),
	}
}

// dayStatements add open-ended focus and the day plan. timer_sessions does not
// store whether a start is an estimate: the table never feeds Core, and the
// projection is rebuilt from commands, which always include the start.
func dayStatements() []string {
	return []string{
		`ALTER TABLE timer_commands ADD COLUMN open_ended INTEGER NOT NULL DEFAULT 0 CHECK (open_ended IN (0, 1))`,
		`ALTER TABLE timer_sessions ADD COLUMN open_ended INTEGER NOT NULL DEFAULT 0 CHECK (open_ended IN (0, 1))`,
		`CREATE TABLE task_plans (
			task_id TEXT PRIMARY KEY,
			day TEXT CHECK (day IS NULL OR length(day) = 10),
			rank INTEGER NOT NULL CHECK (rank BETWEEN -9007199254740991 AND 9007199254740991),
			estimate INTEGER CHECK (estimate BETWEEN 1 AND 12),
			edit_id TEXT NOT NULL,
			updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms BETWEEN 0 AND 9007199254740991),
			CHECK (day IS NOT NULL OR rank = 0)
		) STRICT`,
	}
}

func syncEventLogStatements() []string {
	return []string{
		`CREATE TABLE sync_events (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 128),
			device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
			origin_seq INTEGER NOT NULL CHECK (origin_seq BETWEEN 1 AND 9007199254740991),
			at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 1 AND 9007199254740991),
			action_json TEXT NOT NULL CHECK (json_valid(action_json)),
			UNIQUE(device_id, origin_seq)
		) STRICT`,
		`CREATE INDEX sync_events_device_seq_idx ON sync_events(device_id, origin_seq)`,
		`CREATE TRIGGER sync_events_no_update BEFORE UPDATE ON sync_events
		BEGIN SELECT RAISE(ABORT, 'sync events are immutable'); END`,
		`CREATE TABLE sync_log_state (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			log_epoch INTEGER NOT NULL DEFAULT 1 CHECK (log_epoch BETWEEN 1 AND 9007199254740991),
			compacted_seq INTEGER NOT NULL DEFAULT 0 CHECK (compacted_seq BETWEEN 0 AND 9007199254740991),
			compacted_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (compacted_at_ms BETWEEN 0 AND 9007199254740991),
			snapshot_json TEXT CHECK (snapshot_json IS NULL OR json_valid(snapshot_json))
		) STRICT`,
		`INSERT INTO sync_log_state(singleton, log_epoch, compacted_seq, compacted_at_ms, snapshot_json)
		VALUES (1, 1, 0, 0, NULL)`,
		`CREATE TABLE sync_device_cursors (
			device_id TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 1 AND 128),
			last_synced_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_synced_seq BETWEEN 0 AND 9007199254740991),
			last_seen_at_ms INTEGER NOT NULL CHECK (last_seen_at_ms BETWEEN 1 AND 9007199254740991)
		) STRICT`,
	}
}
