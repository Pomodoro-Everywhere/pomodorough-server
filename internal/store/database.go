package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const (
	fullSynchronousMode         = 2
	userDatabasePragmaQuery     = "?_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)"
	readOnlyDatabasePragmaQuery = "?mode=ro&_pragma=query_only(ON)&_pragma=busy_timeout(5000)"
)

func (s *Store) OpenUser(ctx context.Context, userID string) (*sql.DB, error) {
	path, err := s.userPath(userID)
	if err != nil {
		return nil, err
	}
	db, deletedGeneration, reusable, err := s.openReusableAccount(ctx, path, userID)
	if err != nil || reusable {
		return db, err
	}
	return createAccountDatabase(ctx, path, deletedGeneration)
}

func (s *Store) openReusableAccount(ctx context.Context, path, userID string) (*sql.DB, int64, bool, error) {
	_, statErr := os.Stat(path)
	if errors.Is(statErr, os.ErrNotExist) {
		deletedGeneration, err := s.readDeletedGenerationRecord(userID)
		return nil, deletedGeneration, false, err
	}
	if statErr != nil {
		return nil, 0, false, fmt.Errorf("stat user database: %w", statErr)
	}
	db, err := openDatabase(ctx, path)
	if err != nil {
		return nil, 0, false, err
	}
	generation, err := accountGeneration(ctx, db)
	if err != nil {
		db.Close()
		return nil, 0, false, err
	}
	deletedGeneration, err := s.deletedGenerationForAccount(userID, generation)
	if err != nil {
		db.Close()
		return nil, 0, false, err
	}
	if generation > deletedGeneration {
		return db, deletedGeneration, true, nil
	}
	if err := db.Close(); err != nil {
		return nil, 0, false, fmt.Errorf("close deleted account generation: %w", err)
	}
	if err := removeUserFiles(path); err != nil {
		return nil, 0, false, err
	}
	s.invalidateAccountCache(userID)
	return nil, deletedGeneration, false, nil
}

func createAccountDatabase(ctx context.Context, path string, deletedGeneration int64) (*sql.DB, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create user database: %w", err)
	}
	if err := file.Close(); err != nil {
		return nil, fmt.Errorf("close new user database: %w", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, fmt.Errorf("secure user database: %w", err)
	}
	db, err := openDatabase(ctx, path)
	if err != nil {
		return nil, err
	}
	if deletedGeneration == MaxSafeRevision {
		db.Close()
		return nil, ErrRevisionExhausted
	}
	if err := setAccountGeneration(ctx, db, deletedGeneration+1); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func (s *Store) OpenExistingUser(ctx context.Context, userID string) (*sql.DB, error) {
	db, _, err := s.openExistingUserWithGeneration(ctx, userID)
	return db, err
}

func (s *Store) existingUserPath(userID string) (string, error) {
	path, err := s.userPath(userID)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("stat user database: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", ErrNotFound
	}
	return path, nil
}

func (s *Store) openExistingUserWithGeneration(ctx context.Context, userID string) (*sql.DB, int64, error) {
	path, err := s.existingUserPath(userID)
	if err != nil {
		return nil, 0, err
	}
	return s.openExistingAccount(ctx, path, userID)
}

func (s *Store) openExistingAccount(ctx context.Context, path, userID string) (*sql.DB, int64, error) {
	db, err := openDatabase(ctx, path)
	if err != nil {
		return nil, 0, err
	}
	generation, err := accountGeneration(ctx, db)
	if err != nil {
		db.Close()
		return nil, 0, err
	}
	deletedGeneration, err := s.deletedGenerationForAccount(userID, generation)
	if err != nil {
		db.Close()
		return nil, 0, err
	}
	if generation > deletedGeneration {
		return db, generation, nil
	}
	if err := db.Close(); err != nil {
		return nil, 0, fmt.Errorf("close deleted account generation: %w", err)
	}
	if err := removeUserFiles(path); err != nil {
		return nil, 0, err
	}
	s.invalidateAccountCache(userID)
	return nil, 0, ErrAccountDeleted
}

// openExistingUserReadOnly opens an up-to-date WAL account database without
// acquiring a write lock or checkpointing on close. Callers fall back to the
// read-write path whenever migration, WAL recovery, or stale-generation purge
// is needed.
func (s *Store) openExistingUserReadOnly(ctx context.Context, userID string) (*sql.DB, int64, bool, error) {
	path, err := s.existingUserPath(userID)
	if err != nil {
		return nil, 0, false, err
	}
	db, generation, ok := openAccountReadOnly(ctx, path)
	if !ok {
		return nil, 0, false, nil
	}
	deletedGeneration, err := s.deletedGenerationForAccount(userID, generation)
	if err != nil {
		_ = db.Close()
		return nil, 0, false, err
	}
	if generation <= deletedGeneration {
		_ = db.Close()
		return nil, 0, false, nil
	}
	return db, generation, true, nil
}

func openAccountReadOnly(ctx context.Context, path string) (*sql.DB, int64, bool) {
	query := readOnlyDatabasePragmaQuery
	if _, statErr := os.Stat(path + "-wal"); errors.Is(statErr, os.ErrNotExist) {
		query += "&immutable=1"
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+query)
	if err != nil {
		return nil, 0, false
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	generation, ok := verifyReadOnlyAccountConn(ctx, db)
	if !ok {
		_ = db.Close()
		return nil, 0, false
	}
	return db, generation, true
}

func verifyReadOnlyAccountConn(ctx context.Context, db *sql.DB) (int64, bool) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return 0, false
	}
	defer conn.Close()
	version, err := readSchemaVersion(ctx, conn)
	if err != nil || version != schemaVersion {
		return 0, false
	}
	var generation int64
	if err := conn.QueryRowContext(ctx, `SELECT generation FROM account_metadata WHERE singleton = 1`).Scan(&generation); err != nil {
		return 0, false
	}
	if generation < 1 || generation > MaxSafeRevision {
		return 0, false
	}
	return generation, true
}

func openDatabase(ctx context.Context, path string) (*sql.DB, error) {
	dsn := "file:" + filepath.ToSlash(path) + userDatabasePragmaQuery
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open user database: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	version, err := verifyDatabaseConnection(ctx, db)
	if err != nil {
		db.Close()
		return nil, err
	}
	if version != schemaVersion {
		if err := migrate(ctx, db); err != nil {
			db.Close()
			return nil, err
		}
	}
	return db, nil
}

func verifyDatabaseConnection(ctx context.Context, db *sql.DB) (int, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return 0, fmt.Errorf("connect to user database: %w", err)
	}
	defer conn.Close()
	if err := verifyDurabilityOnConn(ctx, conn); err != nil {
		return 0, fmt.Errorf("verify user database durability: %w", err)
	}
	version, err := readSchemaVersion(ctx, conn)
	if err != nil {
		return 0, fmt.Errorf("read schema version: %w", err)
	}
	if err := validateSchemaVersion(version); err != nil {
		return 0, err
	}
	return version, nil
}

func verifyDatabaseDurability(ctx context.Context, db *sql.DB) error {
	conn, err := db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("acquire database connection: %w", err)
	}
	defer conn.Close()
	return verifyDurabilityOnConn(ctx, conn)
}

func verifyDurabilityOnConn(ctx context.Context, conn *sql.Conn) error {
	var journalMode string
	if err := conn.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&journalMode); err != nil {
		return fmt.Errorf("read journal mode: %w", err)
	}
	if journalMode != "wal" {
		return fmt.Errorf("journal mode %q; require WAL", journalMode)
	}
	var synchronousMode int
	if err := conn.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&synchronousMode); err != nil {
		return fmt.Errorf("read synchronous mode: %w", err)
	}
	if synchronousMode != fullSynchronousMode {
		return fmt.Errorf("synchronous mode %d; require FULL (%d)", synchronousMode, fullSynchronousMode)
	}
	return nil
}
