package db

import (
	"context"
	"os"
	"testing"
	"time"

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
		marker := SpecPendingMarker("old")
		if pkg == "legacy" {
			marker = ""
		}
		if err := ClearPendingSpec(pool, pkg, "1", marker); err != nil {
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
	for _, pod := range []string{"old", "new"} {
		if err := MarkSpecPending(pool, "success", "1", pod); err != nil {
			t.Fatal(err)
		}
	}
	for _, pod := range []string{"old", "new"} {
		if err := FinishPendingSpec(pool, "success", "1", pod, `{"pod":"`+pod+`"}`, time.Now(), ""); err != nil {
			t.Fatal(err)
		}
	}
	var winner string
	if err := pool.QueryRow(ctx, `SELECT specs->>'pod' FROM source_spec WHERE package='success'`).Scan(&winner); err != nil || winner != "new" {
		t.Fatalf("overlapping refresh: %s, %v", winner, err)
	}
}
