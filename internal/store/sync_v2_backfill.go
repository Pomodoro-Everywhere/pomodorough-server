package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
)

type backfillRow struct {
	id         string
	deviceID   string
	atMs       int64
	actionJSON string
}

func backfillSyncEvents(ctx context.Context, conn *sql.Conn) error {
	var rows []backfillRow
	collectors := []func(context.Context, *sql.Conn) ([]backfillRow, error){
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
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].atMs != rows[j].atMs {
			return rows[i].atMs < rows[j].atMs
		}
		if rows[i].deviceID != rows[j].deviceID {
			return rows[i].deviceID < rows[j].deviceID
		}
		return rows[i].id < rows[j].id
	})
	return insertBackfillRows(ctx, conn, rows)
}

func insertBackfillRows(ctx context.Context, conn *sql.Conn, rows []backfillRow) error {
	deviceSeq := make(map[string]int64)
	for _, row := range rows {
		deviceSeq[row.deviceID]++
		atMs := max(row.atMs, int64(1))
		if _, err := conn.ExecContext(
			ctx,
			`INSERT OR IGNORE INTO sync_events(id, device_id, origin_seq, at_ms, action_json)
			 VALUES (?, ?, ?, ?, ?)`,
			row.id, row.deviceID, deviceSeq[row.deviceID], atMs, row.actionJSON,
		); err != nil {
			return fmt.Errorf("backfill sync event %s: %w", row.id, err)
		}
	}
	return nil
}

func tableHasColumns(ctx context.Context, conn *sql.Conn, table string, required ...string) (bool, error) {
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

func collectTimerBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "timer_commands", "id", "device_id", "timer_id", "command_type", "open_ended")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT id, device_id, timer_id, task_id, command_type, phase,
		       planned_duration_ms, occurred_at_ms, observed_elapsed_ms, open_ended
		FROM timer_commands`)
	if err != nil {
		return nil, fmt.Errorf("query timer_commands backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID, timerID, cmdType, phase string
		var taskID sql.NullString
		var plannedMs, atMs, elapsedMs int64
		var openEnded int
		if err := rows.Scan(&id, &deviceID, &timerID, &taskID, &cmdType, &phase, &plannedMs, &atMs, &elapsedMs, &openEnded); err != nil {
			return nil, fmt.Errorf("scan timer backfill: %w", err)
		}
		action := timerBackfillAction(timerID, taskID, cmdType, phase, plannedMs, elapsedMs, openEnded != 0)
		encoded, err := json.Marshal(action)
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{id: id, deviceID: deviceID, atMs: atMs, actionJSON: string(encoded)})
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
		action["observedElapsedMs"] = max(elapsedMs, int64(0))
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
	atMs                                int64
}

func collectTaskBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "task_operations", "id", "device_id", "task_id", "operation_type", "title", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT id, device_id, task_id, operation_type, title, occurred_at_ms
		FROM task_operations`)
	if err != nil {
		return nil, fmt.Errorf("query task_operations backfill: %w", err)
	}
	defer rows.Close()
	titleToID := make(map[string]string)
	var raw []rawTaskBackfillOp
	for rows.Next() {
		var item rawTaskBackfillOp
		if err := rows.Scan(&item.id, &item.deviceID, &item.taskID, &item.opType, &item.title, &item.atMs); err != nil {
			return nil, fmt.Errorf("scan task backfill: %w", err)
		}
		if item.opType == "upsert" {
			titleToID[item.title] = item.taskID
		}
		raw = append(raw, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return encodeTaskBackfill(raw, titleToID)
}

func encodeTaskBackfill(raw []rawTaskBackfillOp, titleToID map[string]string) ([]backfillRow, error) {
	out := make([]backfillRow, 0, len(raw))
	for _, item := range raw {
		action := map[string]any{"taskId": item.taskID}
		switch item.opType {
		case "upsert":
			action["type"] = "task.upsert"
			action["title"] = item.title
		case "rename":
			if newID, ok := titleToID[item.title]; ok && newID != item.taskID {
				action["type"] = "task.rename"
				action["newTaskId"] = newID
				action["title"] = item.title
			} else {
				action["type"] = "task.delete"
			}
		default:
			action["type"] = "task.delete"
		}
		encoded, err := json.Marshal(action)
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{id: item.id, deviceID: item.deviceID, atMs: item.atMs, actionJSON: string(encoded)})
	}
	return out, nil
}

func collectDurationBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "duration_operations", "id", "device_id", "phase", "duration_ms", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT id, device_id, phase, duration_ms, occurred_at_ms FROM duration_operations`)
	if err != nil {
		return nil, fmt.Errorf("query duration_operations backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID, phase string
		var durationMs, atMs int64
		if err := rows.Scan(&id, &deviceID, &phase, &durationMs, &atMs); err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{
			"type": "pref.duration", "phase": phase, "durationMs": durationMs,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{id: id, deviceID: deviceID, atMs: atMs, actionJSON: string(encoded)})
	}
	return out, rows.Err()
}

func collectAutoStartBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "auto_start_operations", "id", "device_id", "enabled", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT id, device_id, enabled, occurred_at_ms FROM auto_start_operations`)
	if err != nil {
		return nil, fmt.Errorf("query auto_start_operations backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID string
		var enabled int
		var atMs int64
		if err := rows.Scan(&id, &deviceID, &enabled, &atMs); err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(map[string]any{
			"type": "pref.autoStart", "enabled": enabled != 0,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, backfillRow{id: id, deviceID: deviceID, atMs: atMs, actionJSON: string(encoded)})
	}
	return out, rows.Err()
}

func collectSelectedTaskBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
	ok, err := tableHasColumns(ctx, conn, "selected_task_operations", "id", "device_id", "task_id", "occurred_at_ms")
	if err != nil || !ok {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `
		SELECT id, device_id, task_id, occurred_at_ms FROM selected_task_operations`)
	if err != nil {
		return nil, fmt.Errorf("query selected_task_operations backfill: %w", err)
	}
	defer rows.Close()
	var out []backfillRow
	for rows.Next() {
		var id, deviceID string
		var taskID sql.NullString
		var atMs int64
		if err := rows.Scan(&id, &deviceID, &taskID, &atMs); err != nil {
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
		out = append(out, backfillRow{id: id, deviceID: deviceID, atMs: atMs, actionJSON: string(encoded)})
	}
	return out, rows.Err()
}

func collectCompletionBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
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
			id: editID, deviceID: "legacy-backfill", atMs: max(atMs, int64(1)), actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}

func collectPlanBackfill(ctx context.Context, conn *sql.Conn) ([]backfillRow, error) {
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
			id: editID, deviceID: "legacy-backfill", atMs: max(atMs, int64(1)), actionJSON: string(encoded),
		})
	}
	return out, rows.Err()
}
