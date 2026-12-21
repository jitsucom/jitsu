package db

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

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
		if strings.Contains(tc.got, marker) || len(tc.got) > tc.max+64 || !strings.Contains(tc.got, "[truncated") {
			t.Fatalf("%s: len %d, marker kept=%v", name, len(tc.got), strings.Contains(tc.got, marker))
		}
	}
	if got := boundText("invalid credentials"); got != "invalid credentials" {
		t.Fatalf("short text changed: %q", got)
	}
}

// Every free-text value written through this package is bounded in the database, for both the sidecar and
// the sync controller. Needs a disposable PostgreSQL with the console's sync tables.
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
	defer pool.Close()
	big, now := hugeText(), time.Now()
	writes := map[string]func() error{
		"InsertSpecError":            func() error { return InsertSpecError(pool, "pkg-a", "1", now, big) },
		"UpsertSpec":                 func() error { return UpsertSpec(pool, "pkg-b", "1", nil, now, big) },
		"UpsertCatalogStatus":        func() error { return UpsertCatalogStatus(pool, "pkg", "1", "k1", now, "FAILED", big) },
		"UpsertRunningCatalogStatus": func() error { return UpsertRunningCatalogStatus(pool, "pkg", "1", "k2", now, "FAILED", big) },
		"UpsertCatalogSuccess":       func() error { return UpsertCatalogSuccess(pool, "pkg", "1", "k3", "{}", now, "SUCCESS", big) },
		"UpsertTaskDescriptionAndError": func() error {
			return UpsertTaskDescriptionAndError(pool, "s", "t1", "pkg", "1", now, "FAILED", big, big)
		},
		"UpsertTaskError":   func() error { return UpsertTaskError(pool, "s", "t2", "pkg", "1", now, "FAILED", big) },
		"UpsertRunningTask": func() error { return UpsertRunningTask(pool, "s", "t3", "pkg", "1", now, "FAILED", big, "{}") },
		"UpsertCheck":       func() error { return UpsertCheck(pool, "pkg", "1", "c1", "FAILED", big, now) },
		"InsertCheckError":  func() error { return InsertCheckError(pool, "pkg", "1", "c2", "FAILED", big, now) },
		"InsertTaskLog": func() error {
			return InsertTaskLog(pool, "0b7c2d9e-6a59-4c8e-9a1e-8c2b8a1f0d11", "ERROR", "src", big, "s", "t1", now)
		},
	}
	for name, write := range writes {
		if err := write(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	for _, q := range []struct {
		what, sql string
		max       int
	}{
		{"source_spec.error", `SELECT coalesce(error,'') FROM source_spec`, MaxStoredTextBytes},
		{"source_catalog.description", `SELECT coalesce(description,'') FROM source_catalog`, MaxStoredTextBytes},
		{"source_task.description", `SELECT coalesce(description,'') FROM source_task`, MaxStoredTextBytes},
		{"source_task.error", `SELECT coalesce(error,'') FROM source_task`, MaxStoredTextBytes},
		{"source_check.description", `SELECT coalesce(description,'') FROM source_check`, MaxStoredTextBytes},
		{"task_log.message", `SELECT message FROM task_log`, MaxLogLineBytes},
	} {
		rows, err := pool.Query(ctx, q.sql)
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
			if strings.Contains(v, marker) || len(v) > q.max+64 {
				t.Errorf("%s: stored %d bytes, marker kept=%v", q.what, len(v), strings.Contains(v, marker))
			}
		}
		rows.Close()
		if n == 0 {
			t.Errorf("%s: no rows written", q.what)
		}
	}
}
