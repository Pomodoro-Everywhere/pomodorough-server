package store

import (
	"context"
	"database/sql"
	"fmt"
)

func (s *Store) ValidateAccountGeneration(ctx context.Context, userID string, generation int64) error {
	_, err := withReadOnlyAccountGeneration(s, ctx, userID, generation, func(*sql.DB) (struct{}, error) {
		return struct{}{}, nil
	})
	return err
}

func withAccountGeneration[T any](s *Store, ctx context.Context, userID string, generation int64, operation func(*sql.DB) (T, error)) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	unlock := s.LockUser(userID)
	defer unlock()
	db, currentGeneration, err := s.openExistingUserWithGeneration(ctx, userID)
	if err != nil {
		return zero, err
	}
	if currentGeneration != generation {
		db.Close()
		return zero, ErrAccountGenerationChanged
	}
	result, operationErr := operation(db)
	closeErr := db.Close()
	if operationErr != nil {
		return zero, operationErr
	}
	if closeErr != nil {
		return zero, fmt.Errorf("close account generation: %w", closeErr)
	}
	return result, nil
}

func withReadOnlyAccountGeneration[T any](s *Store, ctx context.Context, userID string, generation int64, operation func(*sql.DB) (T, error)) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	result, ok, err := runReadOnlyAccountGeneration(s, ctx, userID, generation, operation)
	if err != nil || ok {
		return result, err
	}
	return withAccountGeneration(s, ctx, userID, generation, operation)
}

func runReadOnlyAccountGeneration[T any](s *Store, ctx context.Context, userID string, generation int64, operation func(*sql.DB) (T, error)) (T, bool, error) {
	var zero T
	unlock := s.rlockUser(userID)
	defer unlock()
	db, currentGeneration, ok, err := s.openExistingUserReadOnly(ctx, userID)
	if err != nil || !ok {
		return zero, false, err
	}
	if currentGeneration != generation {
		db.Close()
		return zero, true, ErrAccountGenerationChanged
	}
	result, operationErr := operation(db)
	closeErr := db.Close()
	if operationErr != nil {
		return zero, true, operationErr
	}
	if closeErr != nil {
		return zero, true, fmt.Errorf("close account generation: %w", closeErr)
	}
	return result, true, nil
}
