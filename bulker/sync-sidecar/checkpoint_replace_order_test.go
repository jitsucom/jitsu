package main

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	bulker "github.com/jitsucom/bulker/bulkerlib"
	"github.com/jitsucom/bulker/bulkerlib/types"
	"github.com/jitsucom/bulker/jitsubase/pg"
)

// orderedStream is a destination stream that records, in a list shared by all streams of a test, that it was
// completed, and fails the commit when err is set.
type orderedStream struct {
	name string
	log  *[]string
	err  error
}

func (o *orderedStream) Consume(context.Context, types.Object) (bulker.State, types.Object, error) {
	return bulker.State{}, nil, nil
}
func (o *orderedStream) ConsumeJSON(context.Context, []byte) (bulker.State, types.Object, error) {
	return bulker.State{}, nil, nil
}
func (o *orderedStream) ConsumeMap(context.Context, map[string]any) (bulker.State, types.Object, error) {
	return bulker.State{}, nil, nil
}
func (o *orderedStream) Abort(context.Context) bulker.State { return bulker.State{} }
func (o *orderedStream) Complete(context.Context) (bulker.State, error) {
	*o.log = append(*o.log, o.name)
	return bulker.State{}, o.err
}

// A GLOBAL checkpoint arrives while a replace-table stream and an append stream both hold one buffered row. The append
// stream's commit is rejected by the destination. Committing the replace-table stream replaces its table with the
// partial batch, and the checkpoint cannot be saved afterwards because a stream failed, so a run that stops before the
// stream finishes leaves readers with a partial table. Whatever the order of the stream names, the replacing commit
// must not be made when a commit of the same pass fails. Runs against a real Postgres (skips without docker or -short).
func TestReplaceTableIsNotReplacedWhenAnAppendCommitOfTheSamePassFails(t *testing.T) {
	if testing.Short() {
		t.Skip("starts a real postgres")
	}
	if !dockerAvailable() {
		t.Skip("docker not available")
	}
	dsn, _ := startPostgres(t)
	pool, err := pg.NewPGPool(dsn, pg.WithStatementTimeout(10*time.Second))
	if err != nil {
		t.Fatalf("could not build pool: %v", err)
	}
	defer pool.Close()
	ctx := context.Background()
	for _, ddl := range []string{sourceStateDDL, sourceTaskDDL} {
		if _, err := pool.Exec(ctx, ddl); err != nil {
			t.Fatalf("could not create a table: %v", err)
		}
	}
	for i, tc := range []struct{ name, replacing, appending string }{
		{name: "failing append stream sorts after the replacing stream", replacing: "a_orders", appending: "b_events"},
		{name: "failing append stream sorts before the replacing stream", replacing: "b_orders", appending: "a_events"},
	} {
		syncID := "sync-order-" + string(rune('a'+i))
		t.Run(tc.name, func(t *testing.T) {
			var completed []string
			replacing := NewActiveStream(tc.replacing, "incremental", bulker.ReplaceTable)
			if err := replacing.Begin(&orderedStream{name: tc.replacing, log: &completed}); err != nil {
				t.Fatal(err)
			}
			replacing.bufferedEventsCount = 1
			appending := NewActiveStream(tc.appending, "incremental", bulker.Batch)
			if err := appending.Begin(&orderedStream{name: tc.appending, log: &completed, err: errors.New("destination rejected the batch")}); err != nil {
				t.Fatal(err)
			}
			appending.bufferedEventsCount = 1

			s := &ReadSideCar{
				AbstractSideCar:  &AbstractSideCar{logLevel: "FATAL", dbLogLevel: "FATAL", syncId: syncID, taskId: "task-" + syncID, dbpool: pool, eventsLogService: noopEventsLog{}},
				processedStreams: map[string]*ActiveStream{tc.replacing: replacing, tc.appending: appending},
				lastStream:       appending,
			}
			s.processState(&StateRow{Type: "GLOBAL", GlobalState: &GlobalState{SharedState: map[string]any{"cursor": "c1"}}})

			var saved int
			if err := pool.QueryRow(ctx, "select count(*) from source_state where sync_id = $1", syncID).Scan(&saved); err != nil {
				t.Fatal(err)
			}
			t.Logf("commits attempted, in order: %v; append stream error: %q; checkpoint rows saved: %d", completed, appending.Error, saved)
			if appending.Error == "" {
				t.Fatal("test premise: the append stream's commit must have failed")
			}
			if saved != 0 {
				t.Fatalf("the cursor was saved although a stream failed")
			}
			for _, name := range completed {
				if name == tc.replacing {
					t.Fatalf("the replace-table stream %q was committed (its table replaced) although the commit of %q failed in the same pass: %v", tc.replacing, tc.appending, completed)
				}
			}
			if !reflect.DeepEqual(completed, []string{tc.appending}) {
				t.Fatalf("commits = %v, want only the append stream's attempt", completed)
			}
		})
	}
}

// Control for the test above: when nothing fails, the pass still commits both streams, the appending one first, and the
// checkpoint is saved. Without it "the replace-table stream is not committed" could just mean it never is.
func TestReplaceTableIsCommittedAfterAnAppendCommitThatSucceeds(t *testing.T) {
	if testing.Short() {
		t.Skip("starts a real postgres")
	}
	if !dockerAvailable() {
		t.Skip("docker not available")
	}
	dsn, _ := startPostgres(t)
	pool, err := pg.NewPGPool(dsn, pg.WithStatementTimeout(10*time.Second))
	if err != nil {
		t.Fatalf("could not build pool: %v", err)
	}
	defer pool.Close()
	ctx := context.Background()
	for _, ddl := range []string{sourceStateDDL, sourceTaskDDL} {
		if _, err := pool.Exec(ctx, ddl); err != nil {
			t.Fatalf("could not create a table: %v", err)
		}
	}
	var completed []string
	replacing := NewActiveStream("a_orders", "incremental", bulker.ReplaceTable)
	if err := replacing.Begin(&orderedStream{name: "a_orders", log: &completed}); err != nil {
		t.Fatal(err)
	}
	replacing.bufferedEventsCount = 1
	appending := NewActiveStream("b_events", "incremental", bulker.Batch)
	if err := appending.Begin(&orderedStream{name: "b_events", log: &completed}); err != nil {
		t.Fatal(err)
	}
	appending.bufferedEventsCount = 1
	s := &ReadSideCar{
		AbstractSideCar:  &AbstractSideCar{logLevel: "FATAL", dbLogLevel: "FATAL", syncId: "sync-order-ok", taskId: "task-sync-order-ok", dbpool: pool, eventsLogService: noopEventsLog{}},
		processedStreams: map[string]*ActiveStream{"a_orders": replacing, "b_events": appending},
		lastStream:       appending,
	}
	s.processState(&StateRow{Type: "GLOBAL", GlobalState: &GlobalState{SharedState: map[string]any{"cursor": "c1"}}})
	if want := []string{"b_events", "a_orders"}; !reflect.DeepEqual(completed, want) {
		t.Fatalf("commits = %v, want %v (append first, then the replacement)", completed, want)
	}
	var saved int
	if err := pool.QueryRow(ctx, "select count(*) from source_state where sync_id = 'sync-order-ok'").Scan(&saved); err != nil {
		t.Fatal(err)
	}
	if saved != 1 {
		t.Fatalf("checkpoint rows saved = %d, want 1 after both commits succeeded", saved)
	}
}

// A replacing stream shares its table with an append stream (orders), and an unrelated append stream writes to another
// table (events) and fails. The replacement must wait for the unrelated failure: the order that puts a table-sharing
// replacement before everything else would replace `orders` first and only then learn that the checkpoint cannot be
// saved. The append to the shared table is harmless either way and still goes through. When nothing fails, the
// replacement goes before the append on its own table and after the unrelated one.
func TestSharedTableReplacementWaitsForAnUnrelatedAppendFailure(t *testing.T) {
	if testing.Short() {
		t.Skip("starts a real postgres")
	}
	if !dockerAvailable() {
		t.Skip("docker not available")
	}
	dsn, _ := startPostgres(t)
	pool, err := pg.NewPGPool(dsn, pg.WithStatementTimeout(10*time.Second))
	if err != nil {
		t.Fatalf("could not build pool: %v", err)
	}
	defer pool.Close()
	ctx := context.Background()
	for _, ddl := range []string{sourceStateDDL, sourceTaskDDL} {
		if _, err := pool.Exec(ctx, ddl); err != nil {
			t.Fatalf("could not create a table: %v", err)
		}
	}
	for i, tc := range []struct {
		name       string
		unrelated  error
		wantOrder  []string
		wantSaved  int
		wantErrSet bool
	}{
		{name: "unrelated append fails", unrelated: errors.New("destination rejected the batch"), wantOrder: []string{"c_events", "b_orders"}, wantSaved: 0, wantErrSet: true},
		{name: "nothing fails", wantOrder: []string{"c_events", "a_orders", "b_orders"}, wantSaved: 1},
	} {
		syncID := "sync-three-" + string(rune('a'+i))
		t.Run(tc.name, func(t *testing.T) {
			var completed []string
			open := func(name string, mode bulker.BulkMode, table string, err error) *ActiveStream {
				st := NewActiveStream(name, "incremental", mode)
				st.destinationTable = table
				if e := st.Begin(&orderedStream{name: name, log: &completed, err: err}); e != nil {
					t.Fatal(e)
				}
				st.bufferedEventsCount = 1
				return st
			}
			a := open("a_orders", bulker.ReplaceTable, "public.orders", nil)
			b := open("b_orders", bulker.Batch, "public.orders", nil)
			c := open("c_events", bulker.Batch, "public.events", tc.unrelated)
			s := &ReadSideCar{
				AbstractSideCar:  &AbstractSideCar{logLevel: "FATAL", dbLogLevel: "FATAL", syncId: syncID, taskId: "task-" + syncID, dbpool: pool, eventsLogService: noopEventsLog{}},
				processedStreams: map[string]*ActiveStream{"a_orders": a, "b_orders": b, "c_events": c},
				lastStream:       c,
			}
			s.processState(&StateRow{Type: "GLOBAL", GlobalState: &GlobalState{SharedState: map[string]any{"cursor": "c1"}}})
			var saved int
			_ = pool.QueryRow(ctx, "select count(*) from source_state where sync_id = $1", syncID).Scan(&saved)
			t.Logf("commits attempted, in order: %v | unrelated stream error set: %t | checkpoint rows saved: %d", completed, c.Error != "", saved)
			if !reflect.DeepEqual(completed, tc.wantOrder) {
				t.Fatalf("commits = %v, want %v", completed, tc.wantOrder)
			}
			if saved != tc.wantSaved {
				t.Fatalf("checkpoint rows saved = %d, want %d", saved, tc.wantSaved)
			}
		})
	}
}
