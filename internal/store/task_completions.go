package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"
)

var ErrInvalidCompletion = errors.New("invalid task completion batch")

type TaskCompletion struct {
	TaskID      string `json:"taskId"`
	Done        bool   `json:"done"`
	EditID      string `json:"editId"`
	UpdatedAtMs int64  `json:"updatedAtMs"`
}

type TaskCompletionResult struct {
	Completions []TaskCompletion `json:"completions"`
	Revision    int64            `json:"-"`
	Changed     bool             `json:"-"`
}

var completionEdits = taskEdits[TaskCompletion]{
	load:  loadTaskCompletions,
	merge: mergeCompletions,
	save:  saveCompletions,
	equal: func(a, b TaskCompletion) bool { return a == b },
}

func (s *Store) SyncTaskCompletions(ctx context.Context, userID string, generation int64, changes []json.RawMessage, now time.Time) (TaskCompletionResult, error) {
	result, err := syncTaskEdits(ctx, s, userID, generation, completionEdits, changes, now)
	return TaskCompletionResult{Completions: result.winners, Revision: result.revision, Changed: result.changed}, err
}

func loadTaskCompletions(ctx context.Context, tx *sql.Tx) ([]TaskCompletion, error) {
	rows, err := tx.QueryContext(ctx, `SELECT task_id, done, edit_id, updated_at_ms FROM task_completions ORDER BY task_id`)
	if err != nil {
		return nil, fmt.Errorf("read task completions: %w", err)
	}
	defer rows.Close()
	stored := []TaskCompletion{}
	for rows.Next() {
		var edit TaskCompletion
		if err := rows.Scan(&edit.TaskID, &edit.Done, &edit.EditID, &edit.UpdatedAtMs); err != nil {
			return nil, err
		}
		stored = append(stored, edit)
	}
	return stored, rows.Err()
}

func mergeCompletions(ctx context.Context, taskIDs []string, stored []TaskCompletion, changes []json.RawMessage, now time.Time) ([]TaskCompletion, error) {
	input := struct {
		TaskIDs     []string          `json:"taskIds"`
		Completions []TaskCompletion  `json:"completions"`
		Changes     []json.RawMessage `json:"changes"`
		NowMs       int64             `json:"nowMs"`
	}{taskIDs, stored, changes, now.UnixMilli()}
	var output []coreTaskCompletion
	if err := mergeTaskEdits(ctx, "task.completions.v1", input, &output, ErrInvalidCompletion); err != nil {
		return nil, err
	}
	return validateCompletionProjection(taskIDs, output)
}

type coreTaskCompletion struct {
	TaskID      string `json:"taskId"`
	Done        *bool  `json:"done"`
	EditID      string `json:"editId"`
	UpdatedAtMs *int64 `json:"updatedAtMs"`
}

func validateCompletionProjection(ids []string, output []coreTaskCompletion) ([]TaskCompletion, error) {
	if output == nil || len(output) > len(ids) {
		return nil, errors.New("invalid task completion projection")
	}
	active := make(map[string]bool, len(ids))
	for _, id := range ids {
		active[id] = true
	}
	result := make([]TaskCompletion, len(output))
	var previous string
	for i, item := range output {
		if !active[item.TaskID] || item.TaskID <= previous || !taskEditID.MatchString(item.EditID) ||
			item.Done == nil || item.UpdatedAtMs == nil || *item.UpdatedAtMs < 0 ||
			*item.UpdatedAtMs > MaxSafeRevision || (*item.UpdatedAtMs == 0 && !*item.Done) {
			return nil, errors.New("invalid projected task completion")
		}
		result[i] = TaskCompletion{item.TaskID, *item.Done, item.EditID, *item.UpdatedAtMs}
		previous = item.TaskID
	}
	return result, nil
}

func saveCompletions(ctx context.Context, tx *sql.Tx, stored, winners []TaskCompletion) error {
	previous := make(map[string]TaskCompletion, len(stored))
	for _, edit := range stored {
		previous[edit.TaskID] = edit
	}
	for _, edit := range winners {
		old := previous[edit.TaskID]
		delete(previous, edit.TaskID)
		if old == edit {
			continue
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO task_completions(task_id,done,edit_id,updated_at_ms) VALUES(?,?,?,?)
            ON CONFLICT(task_id) DO UPDATE SET done=excluded.done,edit_id=excluded.edit_id,updated_at_ms=excluded.updated_at_ms`,
			edit.TaskID, edit.Done, edit.EditID, edit.UpdatedAtMs)
		if err != nil {
			return fmt.Errorf("save task completion: %w", err)
		}
	}
	return deleteTaskEdits(ctx, tx, "task_completions", slices.Collect(maps.Keys(previous)))
}
