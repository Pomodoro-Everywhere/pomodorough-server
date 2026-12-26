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

// taskEditID is the canonical form of the UUIDv4 a device gives each edit.
var taskEditID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// taskEdits describes one kind of per-task state that devices edit offline and
// Core merges: completion flags or the day plan. The tables hold one winning
// edit per task.
type taskEdits[E any] struct {
	load  func(ctx context.Context, tx *sql.Tx) ([]E, error)
	merge func(ctx context.Context, taskIDs []string, stored []E, changes []json.RawMessage, now time.Time) ([]E, error)
	save  func(ctx context.Context, tx *sql.Tx, stored, winners []E) error
	equal func(a, b E) bool
}

type taskEditsResult[E any] struct {
	winners  []E
	revision int64
	changed  bool
}

// syncTaskEdits merges changes into the stored edits. Changed winners and the
// account revision commit together.
func syncTaskEdits[E any](ctx context.Context, s *Store, userID string, generation int64, edits taskEdits[E], changes []json.RawMessage, now time.Time) (taskEditsResult[E], error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (taskEditsResult[E], error) {
		var none taskEditsResult[E]
		tx, err := beginLegacySync(ctx, db)
		if err != nil {
			return none, err
		}
		defer tx.Rollback()
		fp, err := readAccountFingerprint(ctx, tx, s.replaceEpoch.Load())
		if err != nil {
			return none, err
		}
		taskIDs, err := s.activeTaskIDs(ctx, tx, userID, fp)
		if err != nil {
			return none, err
		}
		stored, err := edits.load(ctx, tx)
		if err != nil {
			return none, err
		}
		winners, err := edits.merge(ctx, taskIDs, stored, changes, now)
		if err != nil {
			return none, err
		}
		result := taskEditsResult[E]{winners: winners, revision: fp.revision, changed: !slices.EqualFunc(stored, winners, edits.equal)}
		if result.changed {
			if result.revision, err = safeRevisionIncrement(fp.revision); err != nil {
				return none, err
			}
			if err := edits.save(ctx, tx, stored, winners); err != nil {
				return none, err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE account_state SET revision=? WHERE singleton=1`, result.revision); err != nil {
				return none, err
			}
		}
		if err := tx.Commit(); err != nil {
			return none, fmt.Errorf("commit task edits: %w", err)
		}
		return result, nil
	})
}

func (s *Store) activeTaskIDs(ctx context.Context, tx *sql.Tx, userID string, fp accountFingerprint) ([]string, error) {
	if err := validateCanonicalRevision(fp.revision); err != nil {
		return nil, err
	}
	// Normal sync has just projected this account. Its task slice is immutable.
	if cached := s.cache.get(userID); cached != nil && fp.sameAccount(cached.fingerprint) && fp.taskOperations == cached.fingerprint.taskOperations {
		return taskIDs(cached.tasks), nil
	}
	var reduction accountReduction
	if err := reduceTaskProjection(ctx, tx, &reduction); err != nil {
		return nil, err
	}
	return taskIDs(reduction.tasks), nil
}

func taskIDs(tasks []task.Task) []string {
	ids := make([]string, len(tasks))
	for i, item := range tasks {
		ids[i] = item.ID
	}
	return ids
}

// mergeTaskEdits runs a Core merge operation. Core refuses a whole batch when
// one change is wrong; that refusal becomes the caller's invalid-batch error.
func mergeTaskEdits(ctx context.Context, operation string, input, output any, invalid error) error {
	err := callAccountSharedCore(ctx, operation, input, output)
	var rejection *coreRejection
	if errors.As(err, &rejection) {
		return invalid
	}
	return err
}

// deleteTaskEdits removes the stored edits of tasks that no longer have one.
func deleteTaskEdits(ctx context.Context, tx *sql.Tx, table string, taskIDs []string) error {
	for _, id := range taskIDs {
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+table+` WHERE task_id=?`, id); err != nil {
			return err
		}
	}
	return nil
}

// Task IDs derive from titles. Remove completion flags and plans in the same
// transaction as a deletion, even when an older client later recreates the
// same title.
func pruneTaskEdits(ctx context.Context, tx *sql.Tx, tasks []task.Task) (bool, error) {
	active, err := json.Marshal(taskIDs(tasks))
	if err != nil {
		return false, err
	}
	pruned := false
	for _, table := range []string{"task_completions", "task_plans"} {
		result, err := tx.ExecContext(ctx, `DELETE FROM `+table+` WHERE task_id NOT IN (SELECT value FROM json_each(?))`, string(active))
		if err != nil {
			return false, fmt.Errorf("prune %s: %w", table, err)
		}
		count, err := result.RowsAffected()
		if err != nil {
			return false, err
		}
		pruned = pruned || count > 0
	}
	return pruned, nil
}
