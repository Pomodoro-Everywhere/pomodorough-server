package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"

	"pomodorough/internal/task"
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

func (s *Store) SyncTaskCompletions(ctx context.Context, userID string, generation int64, changes []json.RawMessage, now time.Time) (TaskCompletionResult, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (TaskCompletionResult, error) {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return TaskCompletionResult{}, err
		}
		defer tx.Rollback()
		fp, err := readAccountFingerprint(ctx, tx, s.replaceEpoch.Load())
		if err != nil {
			return TaskCompletionResult{}, err
		}
		tasks, err := s.completionTasks(ctx, tx, userID, fp)
		if err != nil {
			return TaskCompletionResult{}, err
		}
		stored, err := loadTaskCompletions(ctx, tx)
		if err != nil {
			return TaskCompletionResult{}, err
		}
		winners, err := mergeCompletions(ctx, tasks, stored, changes, now)
		if err != nil {
			return TaskCompletionResult{}, err
		}
		result := TaskCompletionResult{Completions: winners, Revision: fp.revision, Changed: !slices.Equal(stored, winners)}
		if result.Changed {
			result.Revision, err = safeRevisionIncrement(fp.revision)
			if err != nil {
				return TaskCompletionResult{}, err
			}
			if err := persistCompletions(ctx, tx, stored, result); err != nil {
				return TaskCompletionResult{}, err
			}
		}
		if err := tx.Commit(); err != nil {
			return TaskCompletionResult{}, fmt.Errorf("commit task completions: %w", err)
		}
		return result, nil
	})
}

func (s *Store) completionTasks(ctx context.Context, tx *sql.Tx, userID string, fp accountFingerprint) ([]task.Task, error) {
	if err := validateCanonicalRevision(fp.revision); err != nil {
		return nil, err
	}
	// Normal sync has just projected this account. Its task slice is immutable.
	if cached := s.cache.get(userID); cached != nil && fp.sameAccount(cached.fingerprint) && fp.taskOperations == cached.fingerprint.taskOperations {
		return cached.tasks, nil
	}
	var reduction accountReduction
	if err := reduceTaskProjection(ctx, tx, &reduction); err != nil {
		return nil, err
	}
	return reduction.tasks, nil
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

func mergeCompletions(ctx context.Context, tasks []task.Task, stored []TaskCompletion, changes []json.RawMessage, now time.Time) ([]TaskCompletion, error) {
	ids := make([]string, len(tasks))
	for i, t := range tasks {
		ids[i] = t.ID
	}
	input := struct {
		TaskIDs     []string          `json:"taskIds"`
		Completions []TaskCompletion  `json:"completions"`
		Changes     []json.RawMessage `json:"changes"`
		NowMs       int64             `json:"nowMs"`
	}{ids, stored, changes, now.UnixMilli()}
	var output []coreTaskCompletion
	if err := callAccountSharedCore(ctx, "task.completions.v1", input, &output); err != nil {
		var rejection *coreRejection
		if errors.As(err, &rejection) {
			return nil, ErrInvalidCompletion
		}
		return nil, err
	}
	return validateCompletionProjection(ids, output)
}

type coreTaskCompletion struct {
	TaskID      string `json:"taskId"`
	Done        *bool  `json:"done"`
	EditID      string `json:"editId"`
	UpdatedAtMs *int64 `json:"updatedAtMs"`
}

var completionEditID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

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
		if !active[item.TaskID] || item.TaskID <= previous || !completionEditID.MatchString(item.EditID) ||
			item.Done == nil || item.UpdatedAtMs == nil || *item.UpdatedAtMs < 0 ||
			*item.UpdatedAtMs > MaxSafeRevision || (*item.UpdatedAtMs == 0 && !*item.Done) {
			return nil, errors.New("invalid projected task completion")
		}
		result[i] = TaskCompletion{item.TaskID, *item.Done, item.EditID, *item.UpdatedAtMs}
		previous = item.TaskID
	}
	return result, nil
}

func persistCompletions(ctx context.Context, tx *sql.Tx, stored []TaskCompletion, result TaskCompletionResult) error {
	previous := make(map[string]TaskCompletion, len(stored))
	for _, edit := range stored {
		previous[edit.TaskID] = edit
	}
	for _, edit := range result.Completions {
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
	for id := range previous {
		if _, err := tx.ExecContext(ctx, `DELETE FROM task_completions WHERE task_id=?`, id); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, `UPDATE account_state SET revision=? WHERE singleton=1`, result.Revision)
	return err
}

// Task IDs derive from titles. Remove flags in the same transaction as a
// deletion, even when an older client later recreates the same title.
func pruneTaskCompletions(ctx context.Context, tx *sql.Tx, tasks []task.Task) (bool, error) {
	ids := make([]string, len(tasks))
	for i, item := range tasks {
		ids[i] = item.ID
	}
	active, err := json.Marshal(ids)
	if err != nil {
		return false, err
	}
	result, err := tx.ExecContext(ctx, `DELETE FROM task_completions WHERE task_id NOT IN (SELECT value FROM json_each(?))`, string(active))
	if err != nil {
		return false, fmt.Errorf("prune task completions: %w", err)
	}
	count, err := result.RowsAffected()
	return count > 0, err
}
