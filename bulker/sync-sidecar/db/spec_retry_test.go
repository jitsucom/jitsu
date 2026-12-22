package db

import (
	"context"
	"errors"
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
	err = pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE package IN ('test','legacy') AND version='1' AND error='retry:syncctl') FROM source_spec`).Scan(&total, &pending)
	if err != nil {
		t.Fatal(err)
	}
	if total != 7 || pending != 2 {
		t.Fatalf("rows left=%d, targeted retry=%d", total, pending)
	}
	if err := InsertSpecError(pool, "test", "1", time.Now(), "late inline error"); err != nil {
		t.Fatal(err)
	}
	if err := DispatchSpec(pool, "test", "1", "retry", false, func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := VerifySpecReservation(pool, "test", "1", "retry"); err != nil {
		t.Fatal(err)
	}
	rejected := errors.New("pod rejected")
	if err := DispatchSpec(pool, "success", "1", "rejected", true, func(context.Context) error { return rejected }); !errors.Is(err, rejected) {
		t.Fatalf("dispatch error: %v", err)
	}
	var valid bool
	if err := pool.QueryRow(ctx, `SELECT specs IS NOT NULL FROM source_spec WHERE package='success'`).Scan(&valid); err != nil || !valid {
		t.Fatalf("failed dispatch lost previous spec: %v", err)
	}
	for _, pod := range []string{"old", "new"} {
		if err := DispatchSpec(pool, "success", "1", pod, true, func(context.Context) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	other := syncTablesInOwnSchema(t, ctx, dsn, "other_"+uuid.NewString()[:8])
	if err := VerifySpecReservation(pool, "success", "1", "new"); err != nil {
		t.Fatal(err)
	}
	if err := VerifySpecReservation(other, "success", "1", "new"); err == nil {
		t.Fatal("accepted another database without the reservation")
	}
	assertCached := func() {
		t.Helper()
		err := DispatchSpec(pool, "success", "1", "duplicate", false, func(context.Context) error { return rejected })
		if !errors.Is(err, ErrSpecCached) {
			t.Fatalf("unexpected duplicate dispatch: %v", err)
		}
	}
	assertCached()
	// Older inline pods and the controller can finish after a forced
	// refresh has reserved a marker. Neither may claim its result.
	if err := InsertSpecError(pool, "success", "1", time.Now(), "late inline failure"); err != nil {
		t.Fatal(err)
	}
	if err := UpsertSpec(pool, "success", "1", `{"pod":"late inline"}`, time.Now(), ""); err != nil {
		t.Fatal(err)
	}
	for _, pod := range []string{"old", "new"} {
		if err := FinishPendingSpec(pool, "success", "1", pod, `{"pod":"`+pod+`"}`, time.Now(), ""); err != nil {
			t.Fatal(err)
		}
	}
	if err := FinishPendingSpec(pool, "success", "1", "new", nil, time.Now(), "connector returned no spec"); err != nil {
		t.Fatal(err)
	}
	var winner string
	if err := pool.QueryRow(ctx, `SELECT specs->>'pod' FROM source_spec WHERE package='success'`).Scan(&winner); err != nil || winner != "new" {
		t.Fatalf("overlapping refresh: %s, %v", winner, err)
	}
	assertCached()
	// A fast completion starts before the dispatch callback has returned.
	complete := make(chan error, 1)
	if err := DispatchSpec(pool, "fast", "1", "pod", false, func(context.Context) error {
		go func() {
			complete <- FinishPendingSpec(pool, "fast", "1", "pod", nil, time.Now(), "connector returned no spec")
		}()
		select {
		case err := <-complete:
			t.Fatalf("completion passed dispatch lock: %v", err)
		case <-time.After(100 * time.Millisecond):
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-complete; err != nil {
		t.Fatal(err)
	}
	var message string
	if err := pool.QueryRow(ctx, `SELECT error FROM source_spec WHERE package='fast'`).Scan(&message); err != nil || message != "connector returned no spec" {
		t.Fatalf("lost early completion: %q, %v", message, err)
	}
	if err := DispatchSpec(pool, "invalid", "1", "pod", false, func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := FinishPendingSpec(pool, "invalid", "1", "pod", `{"value":"\u0000"}`, time.Now(), ""); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT error FROM source_spec WHERE package='invalid' AND specs IS NULL`).Scan(&message); err != nil || message != "connector returned invalid spec data" {
		t.Fatalf("invalid spec did not become a terminal error: %q, %v", message, err)
	}
}
