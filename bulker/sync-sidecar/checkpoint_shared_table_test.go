package main

import (
	"context"
	"net/url"
	"strconv"
	"testing"
	"time"

	bulker "github.com/jitsucom/bulker/bulkerlib"
	"github.com/jitsucom/bulker/bulkerlib/implementations/sql"
	"github.com/jitsucom/bulker/jitsubase/pg"
)

// Two streams of one sync can write to the same destination table (a stream's table name can be set by hand). One of
// them is still on its first replace-table writer, the other has already committed once and reopened in append mode.
// A shared checkpoint commits both. Whatever the order of the stream names, a row the append stream committed must
// still be in the table afterwards: the replace-table commit must not erase what the pass has just appended, and the
// cursor must not be saved for rows that are gone. Runs against a real Postgres through the same bulker the sidecar
// builds (skips without docker or -short).
func TestSharedCheckpointKeepsRowsOfStreamsSharingATable(t *testing.T) {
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
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(u.Port())
	pw, _ := u.User.Password()
	blk, err := bulker.CreateBulker(bulker.Config{
		Id:         "shared-table-test",
		BulkerType: sql.PostgresBulkerTypeId,
		DestinationConfig: map[string]any{
			"host": u.Hostname(), "port": port, "database": "test", "defaultSchema": "public", "username": u.User.Username(), "password": pw,
			"parameters": map[string]any{"sslmode": "disable"},
		},
	})
	if err != nil {
		t.Fatalf("could not create the bulker: %v", err)
	}
	defer blk.Close()

	for i, tc := range []struct{ name, replacing, appending string }{
		{name: "replacing stream sorts before the appending one", replacing: "a_orders", appending: "b_events"},
		{name: "replacing stream sorts after the appending one", replacing: "b_orders", appending: "a_events"},
	} {
		table := "shared_" + string(rune('a'+i))
		syncID := "sync-shared-" + string(rune('a'+i))
		t.Run(tc.name, func(t *testing.T) {
			open := func(name string, mode bulker.BulkMode, id int, src string) *ActiveStream {
				bs, err := blk.CreateStream(syncID+"_"+name, table, mode)
				if err != nil {
					t.Fatalf("CreateStream %s: %v", name, err)
				}
				st := NewActiveStream(name, "incremental", mode)
				// what the sidecar records when it opens the stream (namespace and table)
				st.destinationTable = "public." + table
				if err := st.Begin(bs); err != nil {
					t.Fatal(err)
				}
				if _, _, err := bs.ConsumeMap(ctx, map[string]any{"id": id, "src": src}); err != nil {
					t.Fatalf("consume %s: %v", name, err)
				}
				st.bufferedEventsCount = 1
				return st
			}
			replacing := open(tc.replacing, bulker.ReplaceTable, 1, "from-replacing-stream")
			appending := open(tc.appending, bulker.Batch, 2, "from-appending-stream")

			s := &ReadSideCar{
				AbstractSideCar:  &AbstractSideCar{logLevel: "FATAL", dbLogLevel: "FATAL", syncId: syncID, taskId: "task-" + syncID, dbpool: pool, eventsLogService: noopEventsLog{}},
				blk:              blk,
				processedStreams: map[string]*ActiveStream{tc.replacing: replacing, tc.appending: appending},
				lastStream:       appending,
			}
			s.processState(&StateRow{Type: "GLOBAL", GlobalState: &GlobalState{SharedState: map[string]any{"cursor": "c1"}}})

			var rows []string
			r, err := pool.Query(ctx, "select src from public."+table+" order by id")
			if err != nil {
				t.Logf("table read failed (table may not exist): %v", err)
			} else {
				for r.Next() {
					var v string
					_ = r.Scan(&v)
					rows = append(rows, v)
				}
				r.Close()
			}
			var saved int
			_ = pool.QueryRow(ctx, "select count(*) from source_state where sync_id = $1", syncID).Scan(&saved)
			t.Logf("rows in the shared table: %v | checkpoint rows saved: %d | stream errors: %q / %q", rows, saved, replacing.Error, appending.Error)
			found := false
			for _, v := range rows {
				if v == "from-appending-stream" {
					found = true
				}
			}
			if !found {
				t.Fatalf("the appending stream's committed row is gone from the shared table (rows: %v), checkpoint rows saved: %d", rows, saved)
			}
		})
	}
}
