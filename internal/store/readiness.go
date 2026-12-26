package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	readinessInventoryLimit = 4096
	// oldestReadySchemaVersion is the first schema that stores the account
	// generation, which readiness compares with the deletion ledger.
	oldestReadySchemaVersion = 7
)

type readinessFailure struct {
	code string
	err  error
}

func (e *readinessFailure) Error() string {
	return e.err.Error()
}

func (e *readinessFailure) Unwrap() error {
	return e.err
}

func ReadinessErrorCode(err error) string {
	var failure *readinessFailure
	if errors.As(err, &failure) {
		return failure.code
	}
	return "storage_unavailable"
}

func readinessError(code string, err error) error {
	return &readinessFailure{code: code, err: err}
}

// Ready verifies runtime storage and lifecycle dependencies without changing them.
func (s *Store) Ready(ctx context.Context) error {
	if err := validateReadinessDirectory(ctx, s.usersDir); err != nil {
		return readinessError("storage_unavailable", err)
	}
	if err := validateReadinessDirectory(ctx, s.deletionLedgerDir); err != nil {
		return readinessError("ledger_unavailable", err)
	}
	if err := validateIndependentDeletionLedger(filepath.Dir(s.usersDir), s.deletionLedgerDir); err != nil {
		return readinessError("ledger_unavailable", err)
	}
	ledgerEntries, err := readinessEntries(ctx, s.deletionLedgerDir)
	if err != nil {
		return readinessError("ledger_unavailable", err)
	}
	if err := s.validateReadinessLedger(ctx, ledgerEntries); err != nil {
		return readinessError("lifecycle_invalid", err)
	}
	accountEntries, err := readinessEntries(ctx, s.usersDir)
	if err != nil {
		return readinessError("storage_unavailable", err)
	}
	return s.validateReadinessAccounts(ctx, accountEntries)
}

func validateReadinessDirectory(ctx context.Context, path string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("inspect readiness directory: %w", err)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("readiness path is not a directory")
	}
	if info.Mode().Perm() != 0o700 {
		return errors.New("readiness directory permissions are unsafe or unusable")
	}
	return nil
}

func readinessEntries(ctx context.Context, path string) ([]os.DirEntry, error) {
	directory, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open readiness directory: %w", err)
	}
	entries, readErr := directory.ReadDir(readinessInventoryLimit + 1)
	closeErr := directory.Close()
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return nil, fmt.Errorf("read readiness directory: %w", readErr)
	}
	if closeErr != nil {
		return nil, fmt.Errorf("close readiness directory: %w", closeErr)
	}
	if len(entries) > readinessInventoryLimit {
		return nil, errors.New("readiness inventory exceeds bounded limit")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	return entries, nil
}

func (s *Store) validateReadinessLedger(ctx context.Context, entries []os.DirEntry) error {
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.validateReadinessLedgerEntry(entry); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) validateReadinessLedgerEntry(entry os.DirEntry) error {
	name := entry.Name()
	switch {
	case strings.HasPrefix(name, "account-"):
		return s.validateReadinessLifecycleFile(entry, name)
	case strings.HasPrefix(name, "receipt-"):
		return s.validateReadinessReceiptFile(entry, name)
	case isDeletionRecordName(name):
		return s.validateReadinessDeletionFile(entry, name)
	default:
		return nil
	}
}

func (s *Store) validateReadinessLifecycleFile(entry os.DirEntry, name string) error {
	if err := validateReadinessLedgerFile(entry); err != nil {
		return err
	}
	return s.validateAccountLifecycleEntry(name)
}

func (s *Store) validateReadinessReceiptFile(entry os.DirEntry, name string) error {
	if err := validateReadinessLedgerFile(entry); err != nil {
		return err
	}
	return s.validateReadinessReceipt(name)
}

func (s *Store) validateReadinessDeletionFile(entry os.DirEntry, name string) error {
	if err := validateReadinessLedgerFile(entry); err != nil {
		return err
	}
	_, err := readDeletionRecord(filepath.Join(s.deletionLedgerDir, name))
	return err
}

func validateReadinessLedgerFile(entry os.DirEntry) error {
	info, err := entry.Info()
	if err != nil {
		return fmt.Errorf("inspect readiness ledger file: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return errors.New("readiness ledger file has unsafe or unusable metadata")
	}
	return nil
}

func (s *Store) validateReadinessReceipt(name string) error {
	digest := strings.TrimSuffix(strings.TrimPrefix(name, "receipt-"), ".json")
	if len(digest) != 64 || name != "receipt-"+digest+".json" || strings.Trim(digest, "0123456789abcdef") != "" {
		return errors.New("deletion receipt ledger contains an invalid filename")
	}
	var receipt DeletionReceipt
	found, err := readPrivateJSON(filepath.Join(s.deletionLedgerDir, name), &receipt)
	if err != nil || !found {
		return fmt.Errorf("read deletion receipt inventory: %w", err)
	}
	if !validDeletionReceipt(receipt, "bearer") && !validDeletionReceipt(receipt, "cookie") {
		return errors.New("deletion receipt inventory contains an invalid record")
	}
	return nil
}

func isDeletionRecordName(name string) bool {
	digest := strings.TrimSuffix(name, ".json")
	return name == digest+".json" && len(digest) == 64 && strings.Trim(digest, "0123456789abcdef") == ""
}

func (s *Store) validateReadinessAccounts(ctx context.Context, entries []os.DirEntry) error {
	accounts := make(map[string]struct{})
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return readinessError("storage_unavailable", err)
		}
		if err := collectReadinessAccount(entry, accounts); err != nil {
			return readinessError("storage_unavailable", err)
		}
	}
	return s.validateReadinessAccountInventory(ctx, accounts)
}

func collectReadinessAccount(entry os.DirEntry, accounts map[string]struct{}) error {
	name := entry.Name()
	userID := accountStorageUserID(name)
	if userID == "" {
		if hasAccountStorageSuffix(name) {
			return errors.New("account storage filename is invalid")
		}
		return nil
	}
	accounts[userID] = struct{}{}
	return nil
}

func (s *Store) validateReadinessAccountInventory(ctx context.Context, accounts map[string]struct{}) error {
	userIDs := make([]string, 0, len(accounts))
	for userID := range accounts {
		userIDs = append(userIDs, userID)
	}
	sort.Strings(userIDs)
	for _, userID := range userIDs {
		if err := s.validateReadinessAccount(ctx, userID); err != nil {
			return err
		}
	}
	return nil
}

func hasAccountStorageSuffix(name string) bool {
	return strings.HasSuffix(name, ".sqlite") || strings.HasSuffix(name, ".sqlite-wal") || strings.HasSuffix(name, ".sqlite-shm")
}

func (s *Store) validateReadinessAccount(ctx context.Context, userID string) error {
	if err := ctx.Err(); err != nil {
		return readinessError("storage_unavailable", err)
	}
	unlock := s.rlockUser(userID)
	defer unlock()
	if err := ctx.Err(); err != nil {
		return readinessError("storage_unavailable", err)
	}
	path := filepath.Join(s.usersDir, userID+".sqlite")
	present, walExists, err := inspectReadinessAccountFiles(path)
	if err != nil {
		return err
	}
	if !present {
		return nil
	}
	db, err := openReadinessDatabaseWithWAL(path, walExists)
	if err != nil {
		return readinessError("database_unavailable", err)
	}
	defer db.Close()
	generation, checkErr := validateReadinessDatabase(ctx, db)
	closeErr := db.Close()
	if checkErr != nil {
		return readinessError("database_unavailable", checkErr)
	}
	if closeErr != nil {
		return readinessError("database_unavailable", closeErr)
	}
	if err := s.validateReadinessLifecycle(userID, generation); err != nil {
		return readinessError("lifecycle_invalid", err)
	}
	return nil
}

func inspectReadinessAccountFiles(path string) (bool, bool, error) {
	dbExists, err := readinessStorageFileExists(path, "account database")
	if err != nil {
		return false, false, readinessError("storage_unavailable", err)
	}
	walExists, err := readinessStorageFileExists(path+"-wal", "account database sidecar")
	if err != nil {
		return false, false, readinessError("storage_unavailable", err)
	}
	shmExists, err := readinessStorageFileExists(path+"-shm", "account database sidecar")
	if err != nil {
		return false, false, readinessError("storage_unavailable", err)
	}
	if !dbExists {
		if walExists || shmExists {
			return false, false, readinessError("storage_unavailable", errors.New("account sidecar lacks its database"))
		}
		return false, false, nil
	}
	if walExists != shmExists {
		return false, false, readinessError("database_unavailable", errors.New("account database sidecars are incomplete"))
	}
	return true, walExists, nil
}

func openReadinessDatabase(path string) (*sql.DB, error) {
	walExists, err := readinessStorageFileExists(path+"-wal", "account database sidecar")
	if err != nil {
		return nil, err
	}
	shmExists, err := readinessStorageFileExists(path+"-shm", "account database sidecar")
	if err != nil {
		return nil, err
	}
	if walExists != shmExists {
		return nil, errors.New("account database sidecars are incomplete")
	}
	return openReadinessDatabaseWithWAL(path, walExists)
}

func openReadinessDatabaseWithWAL(path string, walExists bool) (*sql.DB, error) {
	options := "?mode=ro&_pragma=query_only(ON)&_pragma=busy_timeout(1000)"
	if !walExists {
		options += "&immutable=1"
	}
	dsn := (&url.URL{Scheme: "file", Path: filepath.ToSlash(path)}).String() + options
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open account database read-only: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return db, nil
}

func readinessStorageFileExists(path, label string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("inspect %s: %w", label, err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return false, fmt.Errorf("%s has unsafe metadata", label)
	}
	return true, nil
}

func validateReadinessDatabase(ctx context.Context, db *sql.DB) (int64, error) {
	if err := db.PingContext(ctx); err != nil {
		return 0, fmt.Errorf("connect to account database: %w", err)
	}
	var queryOnly, version int
	if err := db.QueryRowContext(ctx, `PRAGMA query_only`).Scan(&queryOnly); err != nil || queryOnly != 1 {
		return 0, errors.New("account database is not read-only")
	}
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		return 0, fmt.Errorf("read account schema version: %w", err)
	}
	// An older account upgrades when it is next opened. Readiness must admit the
	// traffic that opens it, or the first start after an upgrade never gets ready.
	if version < oldestReadySchemaVersion || version > schemaVersion {
		return 0, fmt.Errorf("account schema version %d is unsupported", version)
	}
	var integrity string
	if err := db.QueryRowContext(ctx, `PRAGMA quick_check(1)`).Scan(&integrity); err != nil || integrity != "ok" {
		return 0, errors.New("account database integrity check failed")
	}
	return accountGeneration(ctx, db)
}

func (s *Store) validateReadinessLifecycle(userID string, generation int64) error {
	path, err := s.ledgerPath(userID)
	if err != nil {
		return err
	}
	deletedGeneration, err := readDeletionRecord(path)
	if err != nil {
		return err
	}
	lifecycle, err := s.accountLifecycle(userID)
	if err != nil {
		return err
	}
	if generation <= deletedGeneration || lifecycle.State != accountStateActive || lifecycle.Generation != generation {
		return errors.New("account database is not bound to current ledger lifecycle")
	}
	return nil
}
