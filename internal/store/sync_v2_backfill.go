package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

type backfillRow struct {
	id         string
	deviceID   string
	atMs       int64
	hlcWallMs  int64
	hlcCounter int64
	domain     string
	actionJSON string
}

func backfillSyncEvents(ctx context.Context, conn *sql.Tx) error {
	var rows []backfillRow
	collectors := []func(context.Context, queryer) ([]backfillRow, error){
		collectTimerBackfill,
		collectTaskBackfill,
		collectDurationBackfill,
		collectAutoStartBackfill,
		collectSelectedTaskBackfill,
		collectCompletionBackfill,
		collectPlanBackfill,
	}
	for _, collect := range collectors {
		part, err := collect(ctx, conn)
		if err != nil {
			return err
		}
		rows = append(rows, part...)
	}
	sortBackfillRows(rows)
	preserveHLCOrder(rows)
	return insertBackfillRows(ctx, conn, rows)
}

func sortBackfillRows(rows []backfillRow) {
	sort.Slice(rows, func(i, j int) bool {
		wi, wj := max(rows[i].hlcWallMs, rows[i].atMs), max(rows[j].hlcWallMs, rows[j].atMs)
		if wi != wj {
			return wi < wj
		}
		if rows[i].hlcCounter != rows[j].hlcCounter {
			return rows[i].hlcCounter < rows[j].hlcCounter
		}
		if rows[i].atMs != rows[j].atMs {
			return rows[i].atMs < rows[j].atMs
		}
		if rows[i].deviceID != rows[j].deviceID {
			return rows[i].deviceID < rows[j].deviceID
		}
		if rows[i].id != rows[j].id {
			return rows[i].id < rows[j].id
		}
		return rows[i].domain < rows[j].domain
	})
}

func preserveHLCOrder(rows []backfillRow) {
	lastAtByDomain := make(map[string]int64)
	for i := range rows {
		at := max(rows[i].atMs, int64(1))
		if prev, ok := lastAtByDomain[rows[i].domain]; ok && at <= prev {
			at = prev + 1
		}
		rows[i].atMs = at
		lastAtByDomain[rows[i].domain] = at
	}
}

const migrationPrefix = "v1-import-"

func insertBackfillRows(ctx context.Context, conn *sql.Tx, rows []backfillRow) error {
	ids := make(map[string]int)
	for _, row := range rows {
		ids[row.id]++
	}
	deviceSeq := make(map[string]int64)
	for _, row := range rows {
		// Imported sequences must never advance a live device's compacted clock.
		row.deviceID = fmt.Sprintf("%s%x", migrationPrefix, sha256.Sum256([]byte(row.deviceID)))
		if ids[row.id] > 1 || strings.HasPrefix(row.id, migrationPrefix) {
			row.id = fmt.Sprintf("%s%x", migrationPrefix, sha256.Sum256([]byte(row.domain+"\x00"+row.id)))
		}
		deviceSeq[row.deviceID]++
		atMs := max(row.atMs, int64(1))
		event := SyncV2Event{ID: row.id, DeviceID: row.deviceID, OriginSeq: deviceSeq[row.deviceID], AtMs: atMs}
		reason, err := validateSyncV2EventViaCore(ctx, event, row.actionJSON, atMs)
		if err != nil {
			return err
		}
		if reason != "" {
			return fmt.Errorf("invalid legacy %s event: %s", row.domain, reason)
		}
		if _, err := conn.ExecContext(
			ctx,
			`INSERT INTO sync_events(id, device_id, origin_seq, at_ms, action_json)
			 VALUES (?, ?, ?, ?, ?)`,
			row.id, row.deviceID, deviceSeq[row.deviceID], atMs, row.actionJSON,
		); err != nil {
			return fmt.Errorf("backfill sync event %s: %w", row.id, err)
		}
	}
	return nil
}

func tableHasColumns(ctx context.Context, conn queryer, table string, required ...string) (bool, error) {
	rows, err := conn.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return false, err
	}
	defer rows.Close()
	present := make(map[string]bool)
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return false, err
		}
		present[name] = true
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	for _, col := range required {
		if !present[col] {
			return false, nil
		}
	}
	return true, nil
}

func collectTimerBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "timer_commands", "id", "device_id", "timer_id", "command_type", "open_ended")
	if err != nil || !ok {
		return nil, err
	}
	hasHLC, err := tableHasColumns(ctx, conn, "timer_commands", "hlc_wall_ms", "hlc_counter")
	if err != nil {
		return nil, err
	}
	query := `SELECT id, device_id, timer_id, task_id, command_type, phase,
		       planned_duration_ms, occurred_at_ms, observed_elapsed_ms, open_ended, 0, 0
		FROM timer_commands`
	if hasHLC {
		query = `SELECT id, device_id, timer_id, task_id, command_type, phase,
		       planned_duration_ms, occurred_at_ms, observed_elapsed_ms, open_ended, hlc_wall_ms, hlc_counter
		FROM timer_commands`
	}
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query timer_commands backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID, timerID, cmdType, phase string
		var taskID sql.NullString
		var plannedMs, atMs, elapsedMs, hlcWall, hlcCounter int64
		var openEnded int
		if err := rows.Scan(&id, &deviceID, &timerID, &taskID, &cmdType, &phase, &plannedMs, &atMs, &elapsedMs, &openEnded, &hlcWall, &hlcCounter); err != nil {
			return nil, fmt.Errorf("scan timer backfill: %w", err)
		}
		action := timerBackfillAction(timerID, taskID, cmdType, phase, plannedMs, elapsedMs, openEnded != 0)
		encoded, err := json.Marshal(action)
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: id, deviceID: deviceID, atMs: atMs, hlcWallMs: hlcWall, hlcCounter: hlcCounter,
			domain: "timer", actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}

func timerBackfillAction(
	timerID string,
	taskID sql.NullString,
	cmdType, phase string,
	plannedMs, elapsedMs int64,
	openEnded bool,
) map[string]any {
	action := map[string]any{"type": "timer." + cmdType, "timerId": timerID}
	switch cmdType {
	case "start":
		action["phase"] = phase
		action["plannedDurationMs"] = plannedMs
		if taskID.Valid && taskID.String != "" {
			action["taskId"] = taskID.String
		}
		if openEnded {
			action["openEnded"] = true
		}
	case "pause", "resume", "cancel":
		action["observedElapsedMs"] = min(max(elapsedMs, int64(0)), int64(86400000))
	case "retarget":
		if taskID.Valid && taskID.String != "" {
			action["taskId"] = taskID.String
		} else {
			action["taskId"] = nil
		}
	}
	return action
}

type rawTaskBackfillOp struct {
	id, deviceID, taskID, opType, title string
	atMs, hlcWallMs, hlcCounter         int64
}

func collectTaskBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "task_operations", "id", "device_id", "task_id", "operation_type", "title", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	hasHLC, err := tableHasColumns(ctx, conn, "task_operations", "hlc_wall_ms", "hlc_counter")
	if err != nil {
		return nil, err
	}
	query := `SELECT id, device_id, task_id, operation_type, title, occurred_at_ms, 0, 0 FROM task_operations`
	if hasHLC {
		query = `SELECT id, device_id, task_id, operation_type, title, occurred_at_ms, hlc_wall_ms, hlc_counter FROM task_operations`
	}
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query task_operations backfill: %w", err)
	}
	defer rows.Close()
	var raw []rawTaskBackfillOp
	for rows.Next() {
		var item rawTaskBackfillOp
		if err := rows.Scan(&item.id, &item.deviceID, &item.taskID, &item.opType, &item.title, &item.atMs, &item.hlcWallMs, &item.hlcCounter); err != nil {
			return nil, fmt.Errorf("scan task backfill: %w", err)
		}
		raw = append(raw, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return encodeTaskBackfill(ctx, raw)
}

func encodeTaskBackfill(ctx context.Context, raw []rawTaskBackfillOp) ([]backfillRow, error) {
	out := make([]backfillRow, 0, len(raw))
	for _, item := range raw {
		action := map[string]any{"taskId": item.taskID}
		switch item.opType {
		case "upsert":
			action["type"] = "task.upsert"
			action["title"] = item.title
		case "rename":
			var destination struct {
				ID        string `json:"id"`
				Title     string `json:"title"`
				UTF8Bytes int    `json:"utf8Bytes"`
			}
			if err := callAccountSharedCore(ctx, "task.identity.v1", map[string]string{"title": item.title}, &destination); err != nil {
				return nil, fmt.Errorf("resolve rename destination: %w", err)
			}
			action["type"] = "task.rename"
			action["newTaskId"] = destination.ID
			action["title"] = destination.Title
		case "delete":
			action["type"] = "task.delete"
		default:
			return nil, fmt.Errorf("unknown legacy task operation %q", item.opType)
		}
		encoded, err := json.Marshal(action)
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: item.id, deviceID: item.deviceID, atMs: item.atMs,
			hlcWallMs: item.hlcWallMs, hlcCounter: item.hlcCounter,
			domain: "task", actionJSON: string(encoded),
		})
	}
	return out, nil
}

func collectDurationBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "duration_operations", "id", "device_id", "phase", "duration_ms", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	hasHLC, err := tableHasColumns(ctx, conn, "duration_operations", "hlc_wall_ms", "hlc_counter")
	if err != nil {
		return nil, err
	}
	query := `SELECT id, device_id, phase, duration_ms, occurred_at_ms, 0, 0 FROM duration_operations`
	if hasHLC {
		query = `SELECT id, device_id, phase, duration_ms, occurred_at_ms, hlc_wall_ms, hlc_counter FROM duration_operations`
	}
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query duration_operations backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID, phase string
		var durationMs, atMs, hlcWall, hlcCounter int64
		if err := rows.Scan(&id, &deviceID, &phase, &durationMs, &atMs, &hlcWall, &hlcCounter); err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{
			"type": "pref.duration", "phase": phase, "durationMs": durationMs,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: id, deviceID: deviceID, atMs: atMs, hlcWallMs: hlcWall, hlcCounter: hlcCounter,
			domain: "duration:" + phase, actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}

func collectAutoStartBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "auto_start_operations", "id", "device_id", "enabled", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	hasHLC, err := tableHasColumns(ctx, conn, "auto_start_operations", "hlc_wall_ms", "hlc_counter")
	if err != nil {
		return nil, err
	}
	query := `SELECT id, device_id, enabled, occurred_at_ms, 0, 0 FROM auto_start_operations`
	if hasHLC {
		query = `SELECT id, device_id, enabled, occurred_at_ms, hlc_wall_ms, hlc_counter FROM auto_start_operations`
	}
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query auto_start_operations backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID string
		var enabled int
		var atMs, hlcWall, hlcCounter int64
		if err := rows.Scan(&id, &deviceID, &enabled, &atMs, &hlcWall, &hlcCounter); err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{
			"type": "pref.autoStart", "enabled": enabled != 0,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: id, deviceID: deviceID, atMs: atMs, hlcWallMs: hlcWall, hlcCounter: hlcCounter,
			domain: "autoStart", actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}

func collectSelectedTaskBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "selected_task_operations", "id", "device_id", "task_id", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	hasHLC, err := tableHasColumns(ctx, conn, "selected_task_operations", "hlc_wall_ms", "hlc_counter")
	if err != nil {
		return nil, err
	}
	query := `SELECT id, device_id, task_id, occurred_at_ms, 0, 0 FROM selected_task_operations`
	if hasHLC {
		query = `SELECT id, device_id, task_id, occurred_at_ms, hlc_wall_ms, hlc_counter FROM selected_task_operations`
	}
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("query selected_task_operations backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID string
		var taskID sql.NullString
		var atMs, hlcWall, hlcCounter int64
		if err := rows.Scan(&id, &deviceID, &taskID, &atMs, &hlcWall, &hlcCounter); err != nil {
			return nil, err
		}
		var taskVal any
		if taskID.Valid && taskID.String != "" {
			taskVal = taskID.String
		}
		encoded, err := json.Marshal(map[string]any{
			"type": "pref.selectedTask", "taskId": taskVal,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: id, deviceID: deviceID, atMs: atMs, hlcWallMs: hlcWall, hlcCounter: hlcCounter,
			domain: "selectedTask", actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}

func collectCompletionBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "task_completions", "task_id", "done", "edit_id", "updated_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT task_id, done, edit_id, updated_at_ms FROM task_completions`)
	if err != nil {
		return nil, fmt.Errorf("query task_completions backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var taskID, editID string
		var done int
		var atMs int64
		if err := rows.Scan(&taskID, &done, &editID, &atMs); err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{
			"type": "task.complete", "taskId": taskID, "done": done != 0,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: "legacy:completion:" + taskID + ":" + editID, deviceID: "legacy-backfill",
			atMs: max(atMs, int64(1)), domain: "completion:" + taskID, actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}

func collectPlanBackfill(ctx context.Context, conn queryer) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "task_plans", "task_id", "day", "rank", "estimate", "edit_id", "updated_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT task_id, day, rank, estimate, edit_id, updated_at_ms FROM task_plans`)
	if err != nil {
		return nil, fmt.Errorf("query task_plans backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var taskID, editID string
		var day sql.NullString
		var estimate sql.NullInt64
		var rank, atMs int64
		if err := rows.Scan(&taskID, &day, &rank, &estimate, &editID, &atMs); err != nil {
			return nil, err
		}
		action := map[string]any{"type": "task.plan", "taskId": taskID, "day": nil, "rank": rank, "estimate": nil}
		if day.Valid {
			action["day"] = day.String
		}
		if estimate.Valid {
			action["estimate"] = estimate.Int64
		}
		encoded, err := json.Marshal(action)
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{
			id: "legacy:plan:" + taskID + ":" + editID, deviceID: "legacy-backfill",
			atMs: max(atMs, int64(1)), domain: "plan:" + taskID, actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}
