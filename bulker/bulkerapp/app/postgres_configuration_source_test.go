package app

import (
	"context"
	"errors"
	"os"
	"path"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/sirupsen/logrus"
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

type fakeConfigDB struct {
	rows [][3]string
	down bool // the database does not answer
}

type fakeDownRow struct{}

func (fakeDownRow) Scan(...any) error { return errors.New("connection refused") }

func (f *fakeConfigDB) QueryRow(context.Context, string, ...any) pgx.Row {
	if f.down {
		return fakeDownRow{}
	}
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

// A row that fails to parse must not take a working destination away: the repository keeps the last configuration that parsed for that id, so ingestion for it
// does not turn into 404 until the row is fixed (review of 7 Dec 2026). What it must not do is store the half decoded one.
func TestRefreshKeepsTheLastGoodConfigWhenARowStopsParsing(t *testing.T) {
	buf := captureLogs(t)
	r := newTestSource([][3]string{{"d1", "destination", `{ "id": "d1", "type": "postgres", "usesBulker": true, "credentials": { "password": "FIRST-GOOD" } }`}})
	r.refresh(false)
	first := (*r.connections.Load())["d1"]
	if first == nil || !first.UsesBulker {
		t.Fatalf("the first refresh should load the destination")
	}

	// the same destination, now with a row that fails to parse after its routing fields (a truncated write, a bad updatedAt)
	r.dbpool.(*fakeConfigDB).rows = [][3]string{
		{"d1", "destination", `{ "id": "d1", "type": "postgres", "usesBulker": true, "credentials": { "password": "ROW-NOW-BROKEN" `},
		{"d2", "destination", `{ "id": "d2", "usesBulker": true, "credentials": { "password": "NEVER-PARSED" `},
	}
	r.refresh(false)

	connections := *r.connections.Load()
	if connections["d1"] != first {
		t.Errorf("the destination that stopped parsing should keep its last good configuration, got %v", connections["d1"])
	}
	if connections["d2"] != nil {
		t.Errorf("a destination that never parsed must not be stored half decoded")
	}
	logged := buf.String()
	for _, secret := range []string{"ROW-NOW-BROKEN", "NEVER-PARSED"} {
		if strings.Contains(logged, secret) {
			t.Errorf("a configuration value reached the logs: %q\n%s", secret, logged)
		}
	}
	if !strings.Contains(logged, "failed to parse config for destination d1") {
		t.Errorf("the operator should still learn which destination failed:\n%s", logged)
	}
}

// The cache file holds the credentials of every destination, and storeCached truncates it before it writes, so an interrupted write leaves a file that stops
// in the middle of one. Reading it back must not print the text around the failure (review of 7 Dec 2026).
func TestLoadCachedDoesNotLogTheCredentialsOfATruncatedCache(t *testing.T) {
	buf := captureLogs(t)
	exits := 0
	logger := logrus.StandardLogger()
	oldExit := logger.ExitFunc
	logger.ExitFunc = func(int) { exits++ }
	t.Cleanup(func() { logger.ExitFunc = oldExit })

	dir := t.TempDir()
	truncated := `{"destinations":{"d1":{"id":"d1","type":"postgres","usesBulker":true,"credentials":{"password":"CACHE-SECRET-VALUE","host":"db.internal"`
	if err := os.WriteFile(path.Join(dir, "repository.json"), []byte(truncated), 0o644); err != nil {
		t.Fatal(err)
	}
	r := newTestSource(nil)
	r.cacheDir = dir

	r.loadCached()

	logged := buf.String()
	for _, leaked := range []string{"CACHE-SECRET-VALUE", "db.internal"} {
		if strings.Contains(logged, leaked) {
			t.Errorf("a cached configuration value reached the logs: %q\n%s", leaked, logged)
		}
	}
	if exits != 1 || !strings.Contains(logged, "Error unmarshalling cached repository") {
		t.Errorf("a cache that does not parse is still fatal, and says so (exits=%d):\n%s", exits, logged)
	}
}

const (
	goodEnabledRow  = `{ "id": "d1", "type": "postgres", "usesBulker": true, "credentials": { "password": "FIRST-GOOD" } }`
	brokenEnabled   = `{ "id": "d1", "type": "postgres", "usesBulker": true, "credentials": { "password": "ROW-BROKEN-1" `
	brokenDisabled  = `{ "id": "d1", "type": "postgres", "usesBulker": false, "credentials": { "password": "ROW-BROKEN-2" `
	brokenUnrouted  = `{ "id": "d1", "credentials": { "password": "ROW-BROKEN-3" `
	brokenSyncPlain = `{ "id": "d1", "credentials": { "password": "ROW-BROKEN-4" `
)

// The last good configuration is kept only for a row that would still have been routed: one whose partly decoded usesBulker is false (somebody turned the
// destination off) must not get its old enabled configuration back, or events keep going to the warehouse (review of 7 Dec 2026). A failure before the
// routing field was read counts as not routed, as it did before.
func TestRefreshDoesNotRestoreTheLastConfigOfADisabledDestination(t *testing.T) {
	for name, tc := range map[string]struct {
		tp, row string
		kept    bool
	}{
		"routed, parse fails later": {"destination", brokenEnabled, true},
		"disabled in the row":       {"destination", brokenDisabled, false},
		"failed before the routing": {"destination", brokenUnrouted, false},
		"a sync always routes":      {"sync", brokenSyncPlain, true},
	} {
		t.Run(name, func(t *testing.T) {
			r := newTestSource([][3]string{{"d1", tc.tp, goodEnabledRow}})
			r.refresh(false)
			first := (*r.connections.Load())["d1"]
			if first == nil {
				t.Fatalf("the first refresh should load the destination")
			}
			r.dbpool.(*fakeConfigDB).rows = [][3]string{{"d1", tc.tp, tc.row}}
			r.refresh(false)
			got := (*r.connections.Load())["d1"]
			if tc.kept && got != first {
				t.Errorf("expected the last good configuration to be kept, got %v", got)
			}
			if !tc.kept && got != nil {
				t.Errorf("expected the destination to be left out, got %v", got)
			}
		})
	}
}

// After a restart the snapshot in memory is empty, and a database that answers does not make Bulker read the cache. A row that does not parse then took the
// destination out AND the refresh overwrote repository.json without it (review of 7 Dec 2026). The last good configuration is looked up in the cache.
func TestRefreshAfterARestartRecoversTheLastGoodConfigFromTheCache(t *testing.T) {
	buf := captureLogs(t)
	dir := t.TempDir()
	cache := `{"source":"db-one","destinations":{"d1":` + goodEnabledRow + `}}`
	if err := os.WriteFile(path.Join(dir, "repository.json"), []byte(cache), 0o644); err != nil {
		t.Fatal(err)
	}
	r := newTestSource([][3]string{{"d1", "destination", brokenEnabled}, {"d2", "destination", goodRow}})
	r.cacheDir = dir
	r.sourceID = "db-one"

	r.refresh(false)

	connections := *r.connections.Load()
	if connections["d1"] == nil || !connections["d1"].UsesBulker {
		t.Errorf("the destination should come back from the cache, got %v", connections["d1"])
	}
	if connections["d2"] == nil {
		t.Errorf("a destination whose row parses should load")
	}
	written, err := os.ReadFile(path.Join(dir, "repository.json"))
	if err != nil || !strings.Contains(string(written), `"d1"`) {
		t.Errorf("the cache must still hold the last good destination after the refresh (err %v):\n%s", err, written)
	}
	for _, secret := range []string{"ROW-BROKEN-1"} {
		if strings.Contains(buf.String(), secret) {
			t.Errorf("a configuration value reached the logs: %q", secret)
		}
	}
}

// CONFIG_SOURCE switched to another database (a clone, a restore, another environment) with CACHE_DIR reused: the cache holds the destinations of the other
// database. A row that does not parse here must not bring back the old warehouse configuration of the same destination id, and the refresh must not write it
// into the cache of this source (review of 15 Dec 2026).
func TestRefreshDoesNotRestoreFromACacheOfAnotherDatabase(t *testing.T) {
	for _, tc := range []struct{ name, cacheSource, thisSource string }{
		{"another database", `"source":"db-one",`, "db-two"},
		{"a cache written before the source was recorded", ``, "db-two"},
		{"a source that could not be identified", `"source":"db-one",`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			cache := `{` + tc.cacheSource + `"destinations":{"d1":` + goodEnabledRow + `}}`
			if err := os.WriteFile(path.Join(dir, "repository.json"), []byte(cache), 0o644); err != nil {
				t.Fatal(err)
			}
			r := newTestSource([][3]string{{"d1", "destination", brokenEnabled}, {"d2", "destination", goodRow}})
			r.cacheDir = dir
			r.sourceID = tc.thisSource

			r.refresh(false)

			connections := *r.connections.Load()
			if connections["d1"] != nil {
				t.Errorf("the destination of another database's cache must not come back, got %v", connections["d1"])
			}
			if connections["d2"] == nil {
				t.Errorf("a destination whose row parses should load")
			}
			written, err := os.ReadFile(path.Join(dir, "repository.json"))
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(written), `"d1"`) {
				t.Errorf("the other database's destination was written into the cache of this source:\n%s", written)
			}
			if tc.thisSource != "" && !strings.Contains(string(written), `"source":"`+tc.thisSource+`"`) {
				t.Errorf("the cache should say which source wrote it, got:\n%s", written)
			}
		})
	}
}

// The fingerprint of CONFIG_SOURCE names what selects the configuration rows (the server, the port, the database, the schema of the search_path and the query)
// and nothing that is secret, and it differs when any of them changes.
func TestConfigSourceIDNamesTheDatabaseWithoutItsCredentials(t *testing.T) {
	const query = "select * from enriched_connections"
	one := configSourceID("postgres://deploy:s3cretpassword@db.internal:5432/jitsu?sslmode=require&password=TOPSECRETTOKEN&schema=prod", query)
	same := configSourceID("postgres://other:differentpassword@db.internal:5432/jitsu?schema=prod", query)
	if one == "" || one != same {
		t.Errorf("the same server, database, schema and query should give the same id whatever the credentials: %q vs %q", one, same)
	}
	for name, other := range map[string]string{
		"another host":        configSourceID("postgres://deploy:s3cretpassword@db.clone.internal:5432/jitsu?schema=prod", query),
		"another port":        configSourceID("postgres://deploy:s3cretpassword@db.internal:5433/jitsu?schema=prod", query),
		"another database":    configSourceID("postgres://deploy:s3cretpassword@db.internal:5432/jitsu_clone?schema=prod", query),
		"another schema":      configSourceID("postgres://deploy:s3cretpassword@db.internal:5432/jitsu?schema=staging", query),
		"no schema":           configSourceID("postgres://deploy:s3cretpassword@db.internal:5432/jitsu", query),
		"another search_path": configSourceID("postgres://deploy:s3cretpassword@db.internal:5432/jitsu?search_path=staging", query),
		"another query":       configSourceID("postgres://deploy:s3cretpassword@db.internal:5432/jitsu?schema=prod", "select * from staging_connections"),
	} {
		if other == one {
			t.Errorf("%s must give a different id", name)
		}
	}
	// text that selects other rows must not collide: whitespace inside a quoted identifier names another table, and a separator in a name must not
	// move a boundary between two fields (review of 15 Dec 2026)
	if configSourceID("postgres://x:y@db.internal:5432/jitsu", `select * from "enriched connections"`) == configSourceID("postgres://x:y@db.internal:5432/jitsu", `select * from "enriched  connections"`) {
		t.Errorf("a query with another quoted identifier must give a different id")
	}
	if configSourceID("postgres://x:y@db.internal:5432/cfg%7Ctenant?schema=live", query) == configSourceID("postgres://x:y@db.internal:5432/cfg?schema=tenant|live", query) {
		t.Errorf("a separator inside the database name must not collide with one inside the schema")
	}
	// a SQL_ASCII cluster can hold two databases whose names differ only in bytes that are not valid UTF-8 (/cfg%E9 and /cfg%EA): the fingerprint keeps the
	// bytes as they are (review of 15 Dec 2026)
	latin1a, latin1b := configSourceID("postgres://x:y@db.internal:5432/cfg%E9", query), configSourceID("postgres://x:y@db.internal:5432/cfg%EA", query)
	if latin1a == "" || latin1b == "" || latin1a == latin1b {
		t.Errorf("two databases whose names differ in bytes that are not valid UTF-8 must give different ids: %q vs %q", latin1a, latin1b)
	}
	// the URL form and the key=value form of the same database agree
	if kv := configSourceID("host=db.internal port=5432 dbname=jitsu user=x password=SECRETVALUE", query); kv == "" || kv != configSourceID("postgres://x:y@db.internal:5432/jitsu", query) {
		t.Errorf("the URL and key=value forms of the same database should agree: %q", kv)
	}
	for _, secret := range []string{"s3cretpassword", "TOPSECRETTOKEN", "deploy", "enriched_connections"} {
		if strings.Contains(one, secret) {
			t.Errorf("the id repeats %q: %s", secret, one)
		}
	}
	if configSourceID("not a connection string ::", query) != "" || configSourceID("", query) != "" {
		t.Errorf("a string that cannot be read must give no id")
	}
}

// The first query fails after CONFIG_SOURCE was switched to another database: loadCached serves the cache of the previous one, because that is what the cache is
// for. When the new database answers, a row that does not parse must not find those entries as "the last good configuration", and the refresh must not stamp
// them with the new source (review of 15 Dec 2026).
func TestRefreshAfterStartupRecoveryDoesNotCarryAForeignCacheIntoTheNewSource(t *testing.T) {
	dir := t.TempDir()
	cache := `{"source":"db-one","destinations":{"d1":` + goodEnabledRow + `}}`
	if err := os.WriteFile(path.Join(dir, "repository.json"), []byte(cache), 0o644); err != nil {
		t.Fatal(err)
	}
	r := newTestSource([][3]string{{"d1", "destination", brokenEnabled}, {"d2", "destination", goodRow}})
	r.cacheDir = dir
	r.sourceID = "db-two"
	r.dbpool.(*fakeConfigDB).down = true

	r.refresh(false) // the database does not answer: the cache is served
	if (*r.connections.Load())["d1"] == nil {
		t.Fatalf("the cache should be served while the database is down")
	}

	r.dbpool.(*fakeConfigDB).down = false
	r.refresh(false) // the database answers, and the row of d1 does not parse

	connections := *r.connections.Load()
	if connections["d1"] != nil {
		t.Errorf("the entry of the other database's cache must not survive a refresh of this source, got %v", connections["d1"])
	}
	if connections["d2"] == nil {
		t.Errorf("a destination whose row parses should load")
	}
	written, err := os.ReadFile(path.Join(dir, "repository.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(written), `"d1"`) {
		t.Errorf("the other database's destination was stamped into the cache of this source:\n%s", written)
	}
}

// The same, when the cache is one of this source's own: it is trusted, so the destination keeps its last good configuration through the same sequence.
func TestRefreshAfterStartupRecoveryKeepsTheOwnCacheEntry(t *testing.T) {
	dir := t.TempDir()
	cache := `{"source":"db-one","destinations":{"d1":` + goodEnabledRow + `}}`
	if err := os.WriteFile(path.Join(dir, "repository.json"), []byte(cache), 0o644); err != nil {
		t.Fatal(err)
	}
	r := newTestSource([][3]string{{"d1", "destination", brokenEnabled}})
	r.cacheDir = dir
	r.sourceID = "db-one"
	r.dbpool.(*fakeConfigDB).down = true
	r.refresh(false)
	r.dbpool.(*fakeConfigDB).down = false
	r.refresh(false)
	if got := (*r.connections.Load())["d1"]; got == nil || !got.UsesBulker {
		t.Errorf("an entry of this source's own cache should be kept for a row that stops parsing, got %v", got)
	}
}
