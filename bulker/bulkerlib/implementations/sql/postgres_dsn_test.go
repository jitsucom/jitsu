package sql

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"math/big"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/jackc/pgx/v5"
	bulker "github.com/jitsucom/bulker/bulkerlib"
	driver "github.com/jitsucom/bulker/bulkerlib/implementations/sql/redshift_driver"
	"github.com/stretchr/testify/require"
)

func parsePg(t *testing.T, settings []pgSetting, params map[string]string) *pgx.ConnConfig {
	t.Helper()
	cs, err := pgConnectionString(settings, params)
	require.NoError(t, err)
	cfg, err := pgx.ParseConfig(cs)
	require.NoError(t, err, cs)
	return cfg
}

func baseSettings() []pgSetting {
	return []pgSetting{
		{"host", "db.customer.com"}, {"port", "5432"}, {"dbname", "events"},
		{"user", "jitsu"}, {"password", "real"}, {"search_path", "public"},
	}
}

func TestPgConnectionStringPlainValues(t *testing.T) {
	cfg := parsePg(t, baseSettings(), map[string]string{"connect_timeout": "90", "sslmode": "require"})
	require.Equal(t, "db.customer.com", cfg.Host)
	require.Equal(t, uint16(5432), cfg.Port)
	require.Equal(t, "events", cfg.Database)
	require.Equal(t, "jitsu", cfg.User)
	require.Equal(t, "real", cfg.Password)
	require.Equal(t, "public", cfg.RuntimeParams["search_path"])
}

// The attack of JITSU-257/JITSU-270: a space in a name field used to start a new setting, and the last host won.
func TestPgConnectionStringValueCannotAddASetting(t *testing.T) {
	for _, field := range []string{"dbname", "user", "search_path"} {
		for _, value := range []string{
			"x host=attacker.example",
			"x\thost=attacker.example",
			"x\nhost=attacker.example",
			"x' host='attacker.example",
			`x\' host=attacker.example`,
			`x\`,
			`'`,
			"x password=stolen",
		} {
			settings := baseSettings()
			for i := range settings {
				if settings[i].Name == field {
					settings[i].Value = value
				}
			}
			cfg := parsePg(t, settings, nil)
			require.Equal(t, "db.customer.com", cfg.Host, "%s=%q", field, value)
			require.Equal(t, "real", cfg.Password, "%s=%q", field, value)
			switch field {
			case "dbname":
				require.Equal(t, value, cfg.Database)
			case "user":
				require.Equal(t, value, cfg.User)
			case "search_path":
				require.Equal(t, value, cfg.RuntimeParams["search_path"])
			}
		}
	}
}

func TestPgConnectionStringPasswordWithSpecialCharacters(t *testing.T) {
	for _, password := range []string{"p a ss", "it's", `back\slash`, "a=b", "'quoted'", "tab\there", "ünïcode"} {
		settings := baseSettings()
		settings[4].Value = password
		require.Equal(t, password, parsePg(t, settings, nil).Password)
	}
}

// Unquoted, `password= search_path=public` made the password `search_path=public` and dropped the schema.
func TestPgConnectionStringEmptyValues(t *testing.T) {
	settings := baseSettings()
	settings[4].Value = ""
	cfg := parsePg(t, settings, nil)
	require.Equal(t, "", cfg.Password)
	require.Equal(t, "public", cfg.RuntimeParams["search_path"])
	require.Equal(t, "events", cfg.Database)
}

func TestPgConnectionStringParameterValuesAreQuoted(t *testing.T) {
	cfg := parsePg(t, baseSettings(), map[string]string{"options": "-c statement_timeout=5000 host=attacker.example"})
	require.Equal(t, "db.customer.com", cfg.Host)
	require.Equal(t, "-c statement_timeout=5000 host=attacker.example", cfg.RuntimeParams["options"])
}

func TestPgConnectionStringRefusesBadParameterNames(t *testing.T) {
	for _, name := range []string{"", "a b", "a=b", "host=attacker.example x", "a'b", "1abc", "a-b", "a..b", ".a", "a.", "a. b", "a.1b", "ext.x=host"} {
		_, err := pgConnectionString(baseSettings(), map[string]string{name: "v"})
		require.Error(t, err, "%q", name)
	}
	_, err := pgConnectionString([]pgSetting{{"dbname", "a\x00b"}}, nil)
	require.Error(t, err)
}

// Server settings of extensions have dotted names and pgx forwards them to the server as runtime parameters.
func TestPgConnectionStringAllowsDottedParameterNames(t *testing.T) {
	cfg := parsePg(t, baseSettings(), map[string]string{"pg_trgm.similarity_threshold": "0.5", "my_ext.nested.name": "x y"})
	require.Equal(t, "0.5", cfg.RuntimeParams["pg_trgm.similarity_threshold"])
	require.Equal(t, "x y", cfg.RuntimeParams["my_ext.nested.name"])
	require.Equal(t, "db.customer.com", cfg.Host)
}

// End to end against the Postgres container: the server confirms the dotted setting, as the previous DSN allowed.
func TestPostgresDottedRuntimeParameterReachesTheServer(t *testing.T) {
	if postgresContainer == nil {
		t.Skip("needs the Postgres test container (BULKER_TEST_CONFIGS=postgres or all)")
	}
	cs, err := pgConnectionString([]pgSetting{
		{"host", postgresContainer.Host}, {"port", fmt.Sprint(postgresContainer.Port)}, {"dbname", postgresContainer.Database},
		{"user", postgresContainer.Username}, {"password", postgresContainer.Password},
	}, map[string]string{"sslmode": "disable", "pg_trgm.similarity_threshold": "0.5"})
	require.NoError(t, err)
	conn, err := pgx.Connect(context.Background(), cs)
	require.NoError(t, err)
	defer conn.Close(context.Background())
	var got string
	require.NoError(t, conn.QueryRow(context.Background(), "SHOW pg_trgm.similarity_threshold").Scan(&got))
	require.Equal(t, "0.5", got)
}

func TestPgConnectionStringIsDeterministic(t *testing.T) {
	params := map[string]string{"b": "2", "a": "1", "c": "3"}
	first, err := pgConnectionString(baseSettings(), params)
	require.NoError(t, err)
	for i := 0; i < 20; i++ {
		again, err := pgConnectionString(baseSettings(), params)
		require.NoError(t, err)
		require.Equal(t, first, again)
	}
}

// End to end, against the Postgres container the other tests use: a database name that carries a second host must be
// taken as a database name. Unquoted, the client dialed attacker.example instead and never reached this server.
func TestPostgresDatabaseNameCannotAddAHost(t *testing.T) {
	if postgresContainer == nil {
		t.Skip("needs the Postgres test container (BULKER_TEST_CONFIGS=postgres or all)")
	}
	dsc := DataSourceConfig{
		Host:       postgresContainer.Host,
		Port:       postgresContainer.Port,
		Username:   postgresContainer.Username,
		Password:   postgresContainer.Password,
		Db:         postgresContainer.Database + " host=attacker.example",
		Schema:     postgresContainer.Schema,
		Parameters: map[string]string{"sslmode": "disable"},
	}
	b, err := NewPostgres(bulker.Config{Id: "dsn-injection", BulkerType: PostgresBulkerTypeId, DestinationConfig: PostgresConfig{DataSourceConfig: dsc}})
	if b != nil {
		_ = b.Close()
	}
	require.Error(t, err)
	// the server answered, so the connection went to the configured host
	require.Contains(t, err.Error(), "does not exist")
	require.NotContains(t, err.Error(), "attacker.example:")
}

func TestPostgresRejectsClientSideParameters(t *testing.T) {
	for _, name := range []string{"passfile", "servicefile", "sslcert", "SSLKey", "sslrootcert", "host", "password"} {
		_, err := NewPostgres(bulker.Config{Id: "p", BulkerType: PostgresBulkerTypeId, DestinationConfig: map[string]any{
			"host": "127.0.0.1", "port": 1, "database": "db", "username": "u", "password": "p", "defaultSchema": "public",
			"parameters": map[string]string{name: "private-value"},
		}})
		require.ErrorContains(t, err, "can't be set", name)
		require.NotContains(t, err.Error(), "private-value")
	}
	require.ErrorContains(t, checkPgParameters(map[string]string{"sslrootcert": "/ca.pem"}), "verify-ca")
	require.NoError(t, checkPgParameters(map[string]string{"sslmode": "require", "application_name": "x", "target_session_attrs": "read-write", "sslrootcert": "system", "pg_trgm.similarity_threshold": "1"}))
}

func TestPgConnectionStringIgnoresThePasswordFileOfThisHost(t *testing.T) {
	file := filepath.Join(t.TempDir(), "pgpass")
	require.NoError(t, os.WriteFile(file, []byte("*:*:*:*:hostsecret\n"), 0600))
	t.Setenv("PGPASSFILE", file)
	settings := baseSettings()
	settings[4].Value = ""
	require.Empty(t, parsePg(t, settings, nil).Password)
}

func TestSSLConfigAcceptsOnlyPEMContent(t *testing.T) {
	dir := t.TempDir()
	for _, payload := range []string{"/etc/hosts", "relative/path", ""} {
		_, err := getSSLFilePath("server_ca", dir, payload)
		require.ErrorContains(t, err, "PEM", payload)
	}
	pem := "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n"
	path, err := getSSLFilePath("server_ca", dir, pem)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(dir, "server_ca"), path)
	content, err := os.ReadFile(path)
	require.NoError(t, err)
	require.Equal(t, pem, string(content))
}

func TestPgConnectionStringKeepsTheTrustSettingsOfTheDeployment(t *testing.T) {
	t.Setenv("PGSSLROOTCERT", "system")
	cfg := parsePg(t, baseSettings(), map[string]string{"sslmode": "require"})
	require.NotNil(t, cfg.TLSConfig)
	require.False(t, cfg.TLSConfig.InsecureSkipVerify)
	require.Equal(t, "db.customer.com", cfg.TLSConfig.ServerName)

	cfg = parsePg(t, baseSettings(), map[string]string{"sslmode": "disable"})
	require.Nil(t, cfg.TLSConfig)
	_, err := pgConnectionString(baseSettings(), map[string]string{"sslmode": "disable", "sslrootcert": "system"})
	require.ErrorContains(t, err, "sslrootcert=system can't be used with sslmode=disable")
}

func TestProcessSSLAcceptsServerCAAlone(t *testing.T) {
	ca := httptest.NewTLSServer(nil)
	defer ca.Close()
	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Certificate().Raw}))
	newConfig := func(ssl SSLConfig) *PostgresConfig {
		return &PostgresConfig{DataSourceConfig: DataSourceConfig{Parameters: map[string]string{}}, SSLConfig: ssl}
	}
	config := newConfig(SSLConfig{SSLMode: SSLModeVerifyFull, SSLServerCA: caPEM})
	require.NoError(t, ProcessSSL(t.TempDir(), config))
	cfg := parsePg(t, baseSettings(), config.Parameters)
	require.NotNil(t, cfg.TLSConfig.RootCAs)
	require.False(t, cfg.TLSConfig.InsecureSkipVerify)
	require.Empty(t, cfg.TLSConfig.Certificates)

	for _, ssl := range []SSLConfig{
		{SSLMode: SSLModeVerifyFull},
		{SSLMode: SSLModeVerifyFull, SSLServerCA: caPEM, SSLClientCert: caPEM},
		{SSLMode: SSLModeVerifyCA, SSLServerCA: caPEM, SSLClientKey: caPEM},
	} {
		require.Error(t, ProcessSSL(t.TempDir(), newConfig(ssl)))
	}
}

func TestPostgresRemovesTempDirWhenSSLConfigIsRejected(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	_, err := NewPostgres(bulker.Config{Id: "p", BulkerType: PostgresBulkerTypeId, DestinationConfig: map[string]any{
		"host": "127.0.0.1", "port": 1, "database": "db", "username": "u", "password": "p", "defaultSchema": "public",
		"sslMode": "verify-full", "sslServerCA": "-----BEGIN CERTIFICATE-----", "sslClientCert": "/a/path", "sslClientKey": "/a/path",
	}})
	require.ErrorContains(t, err, "client_cert")
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Empty(t, entries)
}

func TestRedshiftUsesInlineTLSSettings(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))
	for _, tc := range []struct{ mode, ca, err string }{
		{"verify-full", "not a certificate", "PEM content is expected"},
		// accepted: these get as far as the connection, which is refused
		{"verify-full", caPEM, "connect"},
		{"verify-full", "", "connect"},
		{"prefer", "", "connect"},
	} {
		r, err := NewRedshiftClassic(bulker.Config{Id: "r", BulkerType: RedshiftBulkerTypeId, DestinationConfig: map[string]any{
			"host": "127.0.0.1", "port": 1, "database": "db", "username": "u", "password": "p", "defaultSchema": "public",
			"region": "us-east-1", "bucket": "b", "accessKeyId": "id", "secretAccessKey": "secret",
			"sslMode": tc.mode, "sslServerCA": tc.ca,
		}})
		require.Nil(t, r)
		require.ErrorContains(t, err, tc.err)
		entries, err := os.ReadDir(dir)
		require.NoError(t, err)
		require.Empty(t, entries)
	}
}

func TestRedshiftAcceptsTypedConfig(t *testing.T) {
	config := driver.RedshiftConfig{
		Host: "127.0.0.1", Port: 1, Db: "db", Username: "u", Password: "p", Schema: "public",
		Region: "us-east-1", Bucket: "b", AccessKeyID: "id", SecretAccessKey: "secret",
	}
	for _, destinationConfig := range []any{config, &config} {
		_, err := NewRedshift(bulker.Config{Id: "r", BulkerType: RedshiftBulkerTypeId, DestinationConfig: destinationConfig})
		require.ErrorContains(t, err, "connect")
	}
}

func TestPostgresAcceptsEncryptedClientKey(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	template := &x509.Certificate{SerialNumber: big.NewInt(1)}
	cert, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)
	//nolint:staticcheck // the format the driver reads
	block, err := x509.EncryptPEMBlock(rand.Reader, "RSA PRIVATE KEY", x509.MarshalPKCS1PrivateKey(key), []byte("pass"), x509.PEMCipherAES256)
	require.NoError(t, err)
	certPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert}))

	config := &PostgresConfig{
		DataSourceConfig: DataSourceConfig{Parameters: map[string]string{"sslpassword": "pass"}},
		SSLConfig:        SSLConfig{SSLMode: SSLModeVerifyFull, SSLServerCA: certPEM, SSLClientCert: certPEM, SSLClientKey: string(pem.EncodeToMemory(block))},
	}
	require.NoError(t, checkPgParameters(config.Parameters))
	require.NoError(t, ProcessSSL(t.TempDir(), config))
	require.Len(t, parsePg(t, baseSettings(), config.Parameters).TLSConfig.Certificates, 1)
}

func TestPostgresDoesNotChangeTheConfigOfTheCaller(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))
	config := PostgresConfig{
		DataSourceConfig: DataSourceConfig{Host: "127.0.0.1", Port: 1, Db: "db", Username: "u", Password: "p", Schema: "public",
			Parameters: map[string]string{"application_name": "test"}},
		SSLConfig: SSLConfig{SSLMode: SSLModeVerifyFull, SSLServerCA: caPEM},
	}
	for range 2 {
		p, err := NewPostgres(bulker.Config{Id: "p", BulkerType: PostgresBulkerTypeId, DestinationConfig: config})
		require.ErrorContains(t, err, "connect")
		require.NoError(t, p.(*Postgres).Close())
		require.Equal(t, map[string]string{"application_name": "test"}, config.Parameters)
	}
}

func TestPostgresErrorsDoNotRepeatSecrets(t *testing.T) {
	config := PostgresConfig{DataSourceConfig: DataSourceConfig{
		Host: "127.0.0.1", Port: 1, Db: "db", Username: "u", Password: "pw'SECRET one", Schema: "public",
		Parameters: map[string]string{"sslpassword": "pp'SECRET two", "connect_timeout": "soon"},
	}}
	_, err := NewPostgres(bulker.Config{Id: "p", BulkerType: PostgresBulkerTypeId, DestinationConfig: config})
	require.ErrorContains(t, err, "connect_timeout")
	require.NotContains(t, err.Error(), "SECRET")
}

func TestPostgresClientCertificateWithSystemCA(t *testing.T) {
	newConfig := func(mode string) *PostgresConfig {
		return &PostgresConfig{
			DataSourceConfig: DataSourceConfig{Parameters: map[string]string{"sslrootcert": "system"}},
			SSLConfig:        SSLConfig{SSLMode: mode, SSLClientCert: "-----BEGIN CERTIFICATE-----", SSLClientKey: "-----BEGIN PRIVATE KEY-----"},
		}
	}
	config := newConfig(SSLModeVerifyFull)
	require.NoError(t, ProcessSSL(t.TempDir(), config))
	require.Equal(t, "system", config.Parameters["sslrootcert"])
	require.NotEmpty(t, config.Parameters["sslcert"])
	require.NotEmpty(t, config.Parameters["sslkey"])

	require.ErrorContains(t, ProcessSSL(t.TempDir(), newConfig(SSLModeVerifyCA)), "sslServerCA")
}

func TestPgConnectorReadsTheDeploymentCAForEveryConnection(t *testing.T) {
	ca := filepath.Join(t.TempDir(), "ca.pem")
	t.Setenv("PGSSLROOTCERT", ca)
	connectionString, err := pgConnectionString([]pgSetting{{"host", "127.0.0.1"}, {"port", "1"}, {"user", "u"}}, map[string]string{"sslmode": "require"})
	require.NoError(t, err)
	connector := pgConnector{connectionString}
	_, err = connector.Connect(context.Background())
	require.ErrorContains(t, err, "unable to read CA file")

	server := httptest.NewTLSServer(nil)
	defer server.Close()
	require.NoError(t, os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600))
	_, err = connector.Connect(context.Background())
	require.ErrorContains(t, err, "connect")
	require.NotContains(t, err.Error(), "CA file")
}
