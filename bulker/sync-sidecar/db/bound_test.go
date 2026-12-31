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

// A synthetic JWT, assembled at run time so the source holds no token-shaped literal.
const jwtHead = "eyJ" + "hbGciOiJSUzI1NiJ9"

var fakeJWT = jwtHead + ".eyJ" + "zdWIiOiJzeXN0ZW0ifQ" + "." + strings.Repeat("s", 43)

// hugeText is 5 MB of connector-like output: a token at the start (inside every cap) and the marker only past
// every cap.
func hugeText() string {
	return "token " + fakeJWT + " " + strings.Repeat("upstream response body ", 5*1024*1024/23) + marker
}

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

// A token is redacted on every path, including one that straddles the length limit: redaction runs before the cut,
// so no partial token (which would no longer match a pattern) is left behind.
func TestBoundTextRedactsTokens(t *testing.T) {
	jwt := fakeJWT
	for name, tc := range map[string]struct {
		bound func(string) string
		max   int
	}{
		"stored": {boundText, MaxStoredTextBytes},
		"log":    {BoundLogLine, MaxLogLineBytes},
	} {
		short := tc.bound("auth failed, token " + jwt)
		// Place the token where a cut-first would split it: the cut lands about 26 bytes before the limit (room for the
		// truncation note), inside the payload, and a leftover "header.payload-prefix" no longer matches the pattern.
		straddle := tc.bound(strings.Repeat("x", tc.max-55) + jwt + strings.Repeat("y", 100))
		for _, got := range []string{short, straddle} {
			if strings.Contains(got, jwtHead) || len(got) > tc.max {
				t.Fatalf("%s: token kept or too long (%d bytes): %q", name, len(got), got[max(0, len(got)-120):])
			}
		}
		if !strings.Contains(short, "[REDACTED jwt]") {
			t.Fatalf("%s: no redaction marker: %q", name, short)
		}
	}
}

// Every free-text value written through this package is bounded in the database, for both the sidecar and the sync
// controller, while the per-stream statistics JSON in source_task.description is stored whole. Needs a disposable
// PostgreSQL database; the test creates the sync tables in its own schema and drops it, so it can be rerun.
func TestEveryStoredTextIsBounded(t *testing.T) {
	dsn := os.Getenv("SYNCCTL_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set SYNCCTL_TEST_DATABASE_URL to a disposable PostgreSQL database")
	}
	ctx := context.Background()
	run := uuid.NewString()[:8]
	pool := syncTablesInOwnSchema(t, ctx, dsn, "bound_"+run)
	id := func(s string) string { return "bound-" + run + "-" + s }
	pkg := id("pkg")
	sync := id("sync")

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
			if strings.Contains(v, marker) || strings.Contains(v, jwtHead) || len(v) > q.max {
				t.Errorf("%s: stored %d bytes, marker kept=%v, token kept=%v", q.what, len(v), strings.Contains(v, marker), strings.Contains(v, jwtHead))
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

// syncTablesInOwnSchema creates a schema with the console's sync tables, as the Prisma schema defines them
// (webapps/console/prisma/schema.prisma), and returns a pool whose search_path is that schema. The primary keys
// keep their Prisma names because the writes use ON CONFLICT ON CONSTRAINT <table>_pkey. The schema is dropped when
// the test ends.
func syncTablesInOwnSchema(t *testing.T, ctx context.Context, dsn, schema string) *pgxpool.Pool {
	t.Helper()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	// Cleanups run last-in first-out: the test pool closes, then the schema is dropped, then this pool closes.
	t.Cleanup(admin.Close)
	if _, err := admin.Exec(ctx, `CREATE SCHEMA `+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(ctx, `DROP SCHEMA `+schema+` CASCADE`); err != nil {
			t.Errorf("drop schema %s: %v", schema, err)
		}
	})
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	for _, ddl := range []string{
		`CREATE TABLE source_spec (package text NOT NULL, version text NOT NULL, specs jsonb,
			timestamp timestamptz(3) NOT NULL DEFAULT now(), error text,
			CONSTRAINT source_spec_pkey PRIMARY KEY (package, version))`,
		`CREATE TABLE source_check (package text NOT NULL, version text NOT NULL, key text NOT NULL, status text NOT NULL,
			description text, timestamp timestamptz(3) NOT NULL DEFAULT now(),
			CONSTRAINT source_check_pkey PRIMARY KEY (key))`,
		`CREATE TABLE source_catalog (package text NOT NULL, version text NOT NULL, key text NOT NULL, catalog jsonb,
			timestamp timestamptz(3) NOT NULL DEFAULT now(), status text NOT NULL, description text,
			CONSTRAINT source_catalog_pkey PRIMARY KEY (package, version, key))`,
		`CREATE TABLE source_task (sync_id text NOT NULL, task_id text NOT NULL, package text NOT NULL, version text NOT NULL,
			started_at timestamptz(3) NOT NULL DEFAULT now(), updated_at timestamptz(3) NOT NULL DEFAULT now(),
			started_by jsonb, status text NOT NULL, description text, metrics jsonb, error text,
			CONSTRAINT source_task_pkey PRIMARY KEY (task_id))`,
		`CREATE TABLE task_log (id uuid NOT NULL, level text NOT NULL, logger text NOT NULL, message text NOT NULL,
			sync_id text NOT NULL, task_id text NOT NULL, timestamp timestamptz(3) NOT NULL DEFAULT now(),
			CONSTRAINT task_log_pkey PRIMARY KEY (id))`,
	} {
		if _, err := pool.Exec(ctx, ddl); err != nil {
			t.Fatal(err)
		}
	}
	return pool
}
