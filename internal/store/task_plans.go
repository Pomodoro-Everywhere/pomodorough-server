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

var ErrInvalidPlan = errors.New("invalid task plan batch")

const maxTaskEstimate = 12

// TaskPlan is one task's place in a day and the focus sessions it should take.
// A cleared plan keeps its row, so a delayed offline edit cannot restore it.
type TaskPlan struct {
	TaskID      string  `json:"taskId"`
	Day         *string `json:"day"`
	Rank        int64   `json:"rank"`
	Estimate    *int64  `json:"estimate"`
	EditID      string  `json:"editId"`
	UpdatedAtMs int64   `json:"updatedAtMs"`
}

type TaskPlanResult struct {
	Plans    []TaskPlan `json:"plans"`
	Revision int64      `json:"-"`
	Changed  bool       `json:"-"`
}

var planEdits = taskEdits[TaskPlan]{
	load:  loadTaskPlans,
	merge: mergePlans,
	save:  savePlans,
	equal: sameTaskPlan,
}

func (s *Store) SyncTaskPlans(ctx context.Context, userID string, generation int64, changes []json.RawMessage, now time.Time) (TaskPlanResult, error) {
	result, err := syncTaskEdits(ctx, s, userID, generation, planEdits, changes, now)
	return TaskPlanResult{Plans: result.winners, Revision: result.revision, Changed: result.changed}, err
}

func sameTaskPlan(a, b TaskPlan) bool {
	return a.TaskID == b.TaskID && equalOptional(a.Day, b.Day) && a.Rank == b.Rank &&
		equalOptional(a.Estimate, b.Estimate) && a.EditID == b.EditID && a.UpdatedAtMs == b.UpdatedAtMs
}

func equalOptional[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func loadTaskPlans(ctx context.Context, tx *sql.Tx) ([]TaskPlan, error) {
	rows, err := tx.QueryContext(ctx, `SELECT task_id, day, rank, estimate, edit_id, updated_at_ms FROM task_plans ORDER BY task_id`)
	if err != nil {
		return nil, fmt.Errorf("read task plans: %w", err)
	}
	defer rows.Close()
	stored := []TaskPlan{}
	for rows.Next() {
		var plan TaskPlan
		if err := rows.Scan(&plan.TaskID, &plan.Day, &plan.Rank, &plan.Estimate, &plan.EditID, &plan.UpdatedAtMs); err != nil {
			return nil, err
		}
		stored = append(stored, plan)
	}
	return stored, rows.Err()
}

func mergePlans(ctx context.Context, taskIDs []string, stored []TaskPlan, changes []json.RawMessage, now time.Time) ([]TaskPlan, error) {
	input := struct {
		TaskIDs []string          `json:"taskIds"`
		Plans   []TaskPlan        `json:"plans"`
		Changes []json.RawMessage `json:"changes"`
		NowMs   int64             `json:"nowMs"`
	}{taskIDs, stored, changes, now.UnixMilli()}
	var output []coreTaskPlan
	if err := mergeTaskEdits(ctx, "task.plans.v1", input, &output, ErrInvalidPlan); err != nil {
		return nil, err
	}
	return validatePlanProjection(taskIDs, output)
}

type coreTaskPlan struct {
	TaskID      string  `json:"taskId"`
	Day         *string `json:"day"`
	Rank        *int64  `json:"rank"`
	Estimate    *int64  `json:"estimate"`
	EditID      string  `json:"editId"`
	UpdatedAtMs *int64  `json:"updatedAtMs"`
}

func validatePlanProjection(ids []string, output []coreTaskPlan) ([]TaskPlan, error) {
	if output == nil || len(output) > len(ids) {
		return nil, errors.New("invalid task plan projection")
	}
	active := make(map[string]bool, len(ids))
	for _, id := range ids {
		active[id] = true
	}
	result := make([]TaskPlan, len(output))
	var previous string
	for i, item := range output {
		if !active[item.TaskID] || item.TaskID <= previous || !item.valid() {
			return nil, errors.New("invalid projected task plan")
		}
		result[i] = TaskPlan{item.TaskID, item.Day, *item.Rank, item.Estimate, item.EditID, *item.UpdatedAtMs}
		previous = item.TaskID
	}
	return result, nil
}

func (p coreTaskPlan) valid() bool {
	if !taskEditID.MatchString(p.EditID) || p.Rank == nil || p.UpdatedAtMs == nil {
		return false
	}
	if *p.Rank < -MaxSafeRevision || *p.Rank > MaxSafeRevision || *p.UpdatedAtMs < 0 || *p.UpdatedAtMs > MaxSafeRevision {
		return false
	}
	if p.Estimate != nil && (*p.Estimate < 1 || *p.Estimate > maxTaskEstimate) {
		return false
	}
	if p.Day == nil {
		return *p.Rank == 0 && (*p.UpdatedAtMs > 0 || p.Estimate != nil)
	}
	_, err := time.Parse(time.DateOnly, *p.Day)
	return err == nil
}

func savePlans(ctx context.Context, tx *sql.Tx, stored, winners []TaskPlan) error {
	previous := make(map[string]TaskPlan, len(stored))
	for _, plan := range stored {
		previous[plan.TaskID] = plan
	}
	for _, plan := range winners {
		old, known := previous[plan.TaskID]
		delete(previous, plan.TaskID)
		if known && sameTaskPlan(old, plan) {
			continue
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO task_plans(task_id,day,rank,estimate,edit_id,updated_at_ms) VALUES(?,?,?,?,?,?)
			ON CONFLICT(task_id) DO UPDATE SET day=excluded.day,rank=excluded.rank,estimate=excluded.estimate,
				edit_id=excluded.edit_id,updated_at_ms=excluded.updated_at_ms`,
			plan.TaskID, plan.Day, plan.Rank, plan.Estimate, plan.EditID, plan.UpdatedAtMs)
		if err != nil {
			return fmt.Errorf("save task plan: %w", err)
		}
	}
	return deleteTaskEdits(ctx, tx, "task_plans", slices.Collect(maps.Keys(previous)))
}
