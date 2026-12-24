package sql

import (
	"net/url"
	"strings"
	"testing"

	bulker "github.com/jitsucom/bulker/bulkerlib"
	"github.com/jitsucom/bulker/jitsubase/utils"
	"github.com/stretchr/testify/require"
)

func duckDBTestConfig(db string, params map[string]string) *DuckDBConfig {
	return &DuckDBConfig{DataSourceConfig: DataSourceConfig{Db: db, Parameters: params}}
}

func TestDuckDBDsnEscapesAllowedParameters(t *testing.T) {
	dsn, err := duckDBDsn(duckDBTestConfig("my_db", map[string]string{"motherduck_token": "a&b=c", "timezone": "UTC", "motherduck_attach_mode": "single"}))
	require.NoError(t, err)
	parsed, err := url.Parse(dsn)
	require.NoError(t, err)
	require.Equal(t, "my_db", parsed.Opaque)
	require.Equal(t, url.Values{"motherduck_token": {"a&b=c"}, "timezone": {"UTC"}, "motherduck_attach_mode": {"single"}}, parsed.Query())
}

func TestDuckDBDsnRejectsOptionsInDatabaseName(t *testing.T) {
	for _, db := range []string{"db?threads=1", "db#x", "?threads=1"} {
		_, err := duckDBDsn(duckDBTestConfig(db, nil))
		require.ErrorContains(t, err, "database name", db)
	}
}

func TestDuckDBDsnRejectsOtherParameters(t *testing.T) {
	for _, name := range []string{"allow_unsigned_extensions", "extension_directory", "temp_directory", "TimeZone&threads"} {
		_, err := duckDBDsn(duckDBTestConfig("db", map[string]string{name: "private-value"}))
		require.ErrorContains(t, err, "unsupported", name)
		require.NotContains(t, err.Error(), "private-value")
	}
}

func TestDuckDBColumnTypesOption(t *testing.T) {
	d := &DuckDB{}
	check := func(value any) error {
		option, err := bulker.ParseOption("columnTypes", map[string]any{"a": value})
		require.NoError(t, err)
		return d.validateOptions([]bulker.StreamOption{option})
	}
	for _, name := range []string{"text", "VARCHAR(255)", "DECIMAL(18, 2)", "DECIMAL (18,2)", "double precision", "DECIMAL(18,  2)", "decimal ( 18 ,\t2 )", "timestamp(6) with time zone", "INTEGER[]", " INTEGER [ 3 ][] ", "INTEGER ARRAY", "character varying(10)", "CHAR VARYING(10)", "NCHAR VARYING(10)", "national character varying(10)", "TIMESTAMP WITHOUT TIME ZONE"} {
		require.NoError(t, check(name), name)
	}
	for _, name := range []string{"text); SELECT 1; --", "text, b text", "text DEFAULT (1)", "text DEFAULT abs(1)", "bigint CHECK (0)", "text PRIMARY KEY", "text\n", "text\n[]", "text array DEFAULT (1)", "text [abs(1)]", "text 'a'", `STRUCT("a" int)`} {
		require.Error(t, check(name), name)
	}
	require.Error(t, check([]string{"text", "text); SELECT 1; --"}))
}

func TestColumnTypesOptionsAreNotSharedBetweenStreams(t *testing.T) {
	shared, other := WithColumnType("a", "text"), WithColumnType("b", "bigint")
	first, second := &bulker.StreamOptions{}, &bulker.StreamOptions{}
	first.Add(shared)
	second.Add(shared)
	second.Add(other)
	require.Len(t, ColumnTypesOption.Get(first), 1)
	require.Len(t, ColumnTypesOption.Get(second), 2)
}

func TestDuckDBOptionNamesIgnoreCase(t *testing.T) {
	params, err := normalizeKeys(map[string]string{"TimeZone": "Europe/Berlin", "timezone": "Europe/Berlin"})
	require.NoError(t, err)
	utils.MapPutIfAbsent(params, "timezone", "UTC")
	dsn, err := duckDBDsn(duckDBTestConfig("db", params))
	require.NoError(t, err)
	require.Equal(t, "md:db?timezone=Europe%2FBerlin", dsn)

	params, err = normalizeKeys(nil)
	require.NoError(t, err)
	require.NotNil(t, params)

	_, err = normalizeKeys(map[string]string{"motherduck_token": "secret-one", "MotherDuck_Token": "secret-two"})
	require.ErrorContains(t, err, "motherduck_token")
	require.NotContains(t, err.Error(), "secret")
}

func TestDuckDBErrorsDoNotRepeatTheToken(t *testing.T) {
	for _, db := range []string{"my_db\n", "/%zz"} {
		_, err := NewDuckDB(bulker.Config{Id: "d", BulkerType: DuckDBBulkerTypeId, DestinationConfig: map[string]any{
			"motherduckToken": "SECRET", "database": db, "defaultSchema": "main",
		}})
		require.ErrorContains(t, err, "database name", db)
		require.NotContains(t, err.Error(), "SECRET")
	}
}

func TestDuckDBShortOptionNamesGetThePrefix(t *testing.T) {
	for _, name := range []string{"attach_mode", "Saas_Mode", "session_hint", "dbinstance_inactivity_ttl"} {
		params, err := normalizeKeys(map[string]string{name: "x"})
		require.NoError(t, err)
		dsn, err := duckDBDsn(duckDBTestConfig("db", params))
		require.NoError(t, err)
		require.Equal(t, "md:db?motherduck_"+strings.ToLower(name)+"=x", dsn)
	}
	_, err := normalizeKeys(map[string]string{"attach_mode": "single", "motherduck_attach_mode": "workspace"})
	require.ErrorContains(t, err, "motherduck_attach_mode")
}
