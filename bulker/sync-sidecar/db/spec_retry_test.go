package db

import (
	"context"
	"os"
	"testing"

	"github.com/google/uuid"
)

func TestClearPendingSpec(t *testing.T) {
	dsn := os.Getenv("SYNCCTL_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set SYNCCTL_TEST_DATABASE_URL to a disposable PostgreSQL database")
	}
	ctx := context.Background()
	pool := syncTablesInOwnSchema(t, ctx, dsn, "retry_"+uuid.NewString()[:8])
	_, err := pool.Exec(ctx, `INSERT INTO source_spec (package, version, specs, error) VALUES
		('test', '1', NULL, 'pending:syncctl:old'),
		('legacy', '1', NULL, 'pending'),
		('refresh', '1', NULL, 'pending:syncctl:new'),
		('test', '2', NULL, 'pending'),
		('other', '1', NULL, 'pending'),
		('success', '1', '{}', 'pending'),
		('failed', '1', NULL, 'connector error')`)
	if err != nil {
		t.Fatal(err)
	}
	for _, pkg := range []string{"test", "success", "failed", "legacy", "refresh"} {
		if err := ClearPendingSpec(pool, pkg, "1", "old"); err != nil {
			t.Fatal(err)
		}
	}
	var total, pending int
	err = pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE package IN ('test','legacy') AND version='1') FROM source_spec`).Scan(&total, &pending)
	if err != nil {
		t.Fatal(err)
	}
	if total != 5 || pending != 0 {
		t.Fatalf("rows left=%d, targeted pending=%d", total, pending)
	}
}
