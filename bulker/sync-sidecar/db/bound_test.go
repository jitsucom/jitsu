package db

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

const marker = "MARKER-PAST-THE-CAP"

// hugeText is 5 MB of connector-like output with the marker only past every cap.
func hugeText() string { return strings.Repeat("upstream response body ", 5*1024*1024/23) + marker }

func TestBoundTextAndLogLine(t *testing.T) {
	for name, tc := range map[string]struct {
		got string
		max int
	}{
		"stored": {boundText(hugeText()), MaxStoredTextBytes},
		"log":    {BoundLogLine(hugeText()), MaxLogLineBytes},
	} {
		if strings.Contains(tc.got, marker) || len(tc.got) > tc.max || !strings.Contains(tc.got, "[truncated") {
			t.Fatalf("%s: len %d, marker kept=%v", name, len(tc.got), strings.Contains(tc.got, marker))
		}
		// Bounding again (the console bounds on read) keeps the original count.
		if again := boundText(BoundLogLine(tc.got)); tc.max == MaxStoredTextBytes && again != tc.got {
			t.Fatalf("%s: bounding twice changed the value", name)
		}
	}
	if got := boundText("invalid credentials"); got != "invalid credentials" {
		t.Fatalf("short text changed: %q", got)
	}
}

// Every free-text value written through this package is bounded in the database, for both the sidecar and the sync
// controller, while the per-stream statistics JSON in source_task.description is stored whole. Needs a disposable
// PostgreSQL with the console's sync tables; uses its own keys and removes its rows, so it can be rerun.
func TestEveryStoredTextIsBounded(t *testing.T) {
	dsn := os.Getenv("SYNCCTL_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set SYNCCTL_TEST_DATABASE_URL to a disposable PostgreSQL database with the sync tables")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	// Cleanups run last-in first-out: the pool closes after the rows below are removed.
	t.Cleanup(pool.Close)
	run := uuid.NewString()[:8]
	id := func(s string) string { return "bound-" + run + "-" + s }
	pkg := id("pkg")
	sync := id("sync")
	t.Cleanup(func() {
		for _, q := range []string{
			`DELETE FROM source_spec WHERE package = $1`,
			`DELETE FROM source_catalog WHERE package = $1`,
			`DELETE FROM source_check WHERE package = $1`,
			`DELETE FROM source_task WHERE package = $1`,
		} {
			if _, err := pool.Exec(ctx, q, pkg); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		}
		if _, err := pool.Exec(ctx, `DELETE FROM task_log WHERE sync_id = $1`, sync); err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})

	// Per-stream statistics for 100 streams: well over 2 KB, and one stream carries a huge error.
	stats := map[string]any{}
	for i := 0; i < 100; i++ {
		stats[fmt.Sprintf("stream_%03d", i)] = map[string]any{"events": i, "bytes": i * 10, "status": "SUCCESS"}
	}
	statsJSON, _ := json.Marshal(stats)

	big, now := hugeText(), time.Now()
	writes := map[string]func() error{
		"InsertSpecError":            func() error { return InsertSpecError(pool, pkg, "1", now, big) },
		"UpsertSpec":                 func() error { return UpsertSpec(pool, pkg, "2", nil, now, big) },
		"UpsertCatalogStatus":        func() error { return UpsertCatalogStatus(pool, pkg, "1", id("k1"), now, "FAILED", big) },
		"UpsertRunningCatalogStatus": func() error { return UpsertRunningCatalogStatus(pool, pkg, "1", id("k2"), now, "FAILED", big) },
		"UpsertCatalogSuccess":       func() error { return UpsertCatalogSuccess(pool, pkg, "1", id("k3"), "{}", now, "SUCCESS", big) },
		"UpsertTaskDescriptionAndError": func() error {
			return UpsertTaskDescriptionAndError(pool, sync, id("t1"), pkg, "1", now, "PARTIAL", string(statsJSON), big)
		},
		"UpsertTaskError":   func() error { return UpsertTaskError(pool, sync, id("t2"), pkg, "1", now, "FAILED", big) },
		"UpsertRunningTask": func() error { return UpsertRunningTask(pool, sync, id("t3"), pkg, "1", now, "FAILED", big, "{}") },
		"UpsertCheck":       func() error { return UpsertCheck(pool, pkg, "1", id("c1"), "FAILED", big, now) },
		"InsertCheckError":  func() error { return InsertCheckError(pool, pkg, "1", id("c2"), "FAILED", big, now) },
		"InsertTaskLog": func() error {
			return InsertTaskLog(pool, uuid.NewString(), "ERROR", "src", big, sync, id("t1"), now)
		},
	}
	for name, write := range writes {
		if err := write(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	for _, q := range []struct {
		what, sql, arg string
		max            int
	}{
		{"source_spec.error", `SELECT coalesce(error,'') FROM source_spec WHERE package=$1`, pkg, MaxStoredTextBytes},
		{"source_catalog.description", `SELECT coalesce(description,'') FROM source_catalog WHERE package=$1`, pkg, MaxStoredTextBytes},
		{"source_task.error", `SELECT coalesce(error,'') FROM source_task WHERE package=$1`, pkg, MaxStoredTextBytes},
		{"source_check.description", `SELECT coalesce(description,'') FROM source_check WHERE package=$1`, pkg, MaxStoredTextBytes},
		{"task_log.message", `SELECT message FROM task_log WHERE sync_id=$1`, sync, MaxLogLineBytes},
	} {
		rows, err := pool.Query(ctx, q.sql, q.arg)
		if err != nil {
			t.Fatalf("%s: %v", q.what, err)
		}
		n := 0
		for rows.Next() {
			var v string
			if err := rows.Scan(&v); err != nil {
				t.Fatal(err)
			}
			n++
			if strings.Contains(v, marker) || len(v) > q.max {
				t.Errorf("%s: stored %d bytes, marker kept=%v", q.what, len(v), strings.Contains(v, marker))
			}
		}
		rows.Close()
		if n == 0 {
			t.Errorf("%s: no rows written", q.what)
		}
	}
	// The statistics JSON is stored whole and still parses, with every stream.
	var desc string
	if err := pool.QueryRow(ctx, `SELECT description FROM source_task WHERE task_id=$1`, id("t1")).Scan(&desc); err != nil {
		t.Fatal(err)
	}
	var back map[string]any
	if err := json.Unmarshal([]byte(desc), &back); err != nil || len(back) != 100 || len(desc) <= MaxStoredTextBytes {
		t.Fatalf("stats JSON damaged: %d bytes, %d streams, err %v", len(desc), len(back), err)
	}
}
