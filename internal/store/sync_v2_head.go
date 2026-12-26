package store

import (
	"context"
	"database/sql"
)

type EventLogHead struct {
	LogEpoch int64
	HeadSeq  int64
}

func (s *Store) EventLogHead(ctx context.Context, userID string, generation int64) (EventLogHead, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (EventLogHead, error) {
		var head EventLogHead
		err := db.QueryRowContext(ctx, `SELECT log_epoch,
			CASE WHEN protocol=2 THEN
				MAX(compacted_seq, COALESCE((SELECT MAX(seq) FROM sync_events), 0))
			ELSE 0 END
			FROM sync_log_state WHERE singleton=1 AND protocol != 0`).Scan(&head.LogEpoch, &head.HeadSeq)
		if err == sql.ErrNoRows {
			return head, ErrSplitHistory
		}
		return head, err
	})
}
