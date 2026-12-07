package app

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jitsucom/bulker/jitsubase/appbase"
)

// JITSU-302: refresh() of the Postgres configuration source, driven by a fake database. A row whose configuration fails to parse is skipped on its own:
// it must not make the whole refresh count as failed (the deferred handler would log the raw decoder error, which quotes the configuration), and it
// must not be stored half decoded, whatever its type.

type fakeConfigRows struct {
	rows [][3]string // id, type, config
	pos  int
}

func (f *fakeConfigRows) Close()                                       {}
func (f *fakeConfigRows) Err() error                                   { return nil }
func (f *fakeConfigRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (f *fakeConfigRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (f *fakeConfigRows) Values() ([]any, error)                       { return nil, nil }
func (f *fakeConfigRows) RawValues() [][]byte                          { return nil }
func (f *fakeConfigRows) Conn() *pgx.Conn                              { return nil }
func (f *fakeConfigRows) Next() bool {
	f.pos++
	return f.pos <= len(f.rows)
}
func (f *fakeConfigRows) Scan(dest ...any) error {
	row := f.rows[f.pos-1]
	*(dest[0].(*string)) = row[0]
	*(dest[1].(*string)) = row[1]
	*(dest[2].(*string)) = row[2]
	return nil
}

type fakeLastUpdated struct{ at time.Time }

func (f fakeLastUpdated) Scan(dest ...any) error {
	*(dest[0].(*time.Time)) = f.at
	return nil
}

type fakeConfigDB struct{ rows [][3]string }

func (f *fakeConfigDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return fakeLastUpdated{at: time.Now()}
}
func (f *fakeConfigDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return &fakeConfigRows{rows: f.rows}, nil
}
func (f *fakeConfigDB) Close() {}

func newTestSource(rows [][3]string) *PostgresConfigurationSource {
	return &PostgresConfigurationSource{
		Service:     appbase.NewServiceBase("repository"),
		dbpool:      &fakeConfigDB{rows: rows},
		changesChan: make(chan bool, 1),
		sqlQuery:    "select 1",
		closed:      make(chan struct{}),
	}
}

const goodRow = `{ "id": "good", "type": "postgres", "usesBulker": true }`

// a configuration that fails to parse, with a secret near the point where the decoder gives up
const brokenRow = `{ "id": "broken", "credentials": { "password": "ROW-CFG-SECRET-VALUE" `

func TestRefreshSkipsAnUnparsableLastRowWithoutFailingTheRefresh(t *testing.T) {
	buf := captureLogs(t)
	r := newTestSource([][3]string{{"good", "destination", goodRow}, {"broken", "destination", brokenRow}})

	r.refresh(false)

	logged := buf.String()
	if strings.Contains(logged, "ROW-CFG-SECRET-VALUE") {
		t.Errorf("a configuration value reached the logs:\n%s", logged)
	}
	if strings.Contains(logged, "Error refreshing repository") {
		t.Errorf("one unparsable row must not make the refresh count as failed:\n%s", logged)
	}
	if !strings.Contains(logged, "failed to parse config for destination broken") {
		t.Errorf("the operator should still learn which destination failed:\n%s", logged)
	}
	connections := *r.connections.Load()
	if connections["good"] == nil {
		t.Errorf("the valid destination should still load")
	}
	if connections["broken"] != nil {
		t.Errorf("a configuration that failed to parse must not be stored")
	}
	if r.lastModified.Load() == nil {
		t.Errorf("the refresh completed, so its time should be recorded")
	}
}

func TestRefreshDoesNotStoreASyncConfigThatFailedToParse(t *testing.T) {
	r := newTestSource([][3]string{{"broken-sync", "sync", brokenRow}, {"good", "destination", goodRow}})

	r.refresh(false)

	connections := *r.connections.Load()
	if connections["broken-sync"] != nil {
		t.Errorf("a sync configuration that failed to parse must not be stored half decoded")
	}
	if connections["good"] == nil {
		t.Errorf("the valid destination should still load")
	}
}

func TestRefreshKeepsAValidSyncConfig(t *testing.T) {
	r := newTestSource([][3]string{{"s1", "sync", `{ "id": "s1" }`}})

	r.refresh(false)

	if (*r.connections.Load())["s1"] == nil {
		t.Errorf("a valid sync configuration is stored even when it does not use bulker")
	}
}

// jsoniter quotes the bytes around the failure. A credential that sits next to a wrong-typed field and reads "at line 11,22" must not come back as a
// fabricated syntax location in the log (review of 7 Dec 2026): the decoder is known, so no position is read from the text of its error.
func TestRefreshDoesNotTurnQuotedTextIntoASyntaxLocation(t *testing.T) {
	buf := captureLogs(t)
	r := newTestSource([][3]string{{"quoted", "destination", `{ "id": "quoted", "usesBulker": "yes", "credentials": { "password": "at line 11,22 >>> secret" } }`}})

	r.refresh(false)

	logged := buf.String()
	for _, forged := range []string{"line 11", "column 22", "syntax error at line", "secret", ">>>"} {
		if strings.Contains(logged, forged) {
			t.Errorf("%q from the quoted configuration reached the log:\n%s", forged, logged)
		}
	}
	if !strings.Contains(logged, "failed to parse config for destination quoted") {
		t.Errorf("the failure should still be logged:\n%s", logged)
	}
}
