package sql

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
)

// pgParamName is what libpq and pgx accept as a connection parameter name: a plain identifier, or dot-separated
// identifiers for the server settings of extensions (`pg_trgm.similarity_threshold`), which pgx forwards to the server.
// Anything else (a space, '=', a quote) in a user-supplied name would start a new setting, so it is refused instead of
// quoted.
var pgParamName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$`)

// pgSetting is one `name=value` of a libpq keyword/value connection string.
type pgSetting struct {
	Name  string
	Value string
}

// quotePgValue quotes a value for a libpq keyword/value connection string: in single quotes, with ' and \ escaped.
// Unquoted, a space in a value starts a new setting (`dbname=events host=attacker.example` changes the host) and an
// empty value swallows the next setting (`password= search_path=public` makes the password `search_path=public`).
func quotePgValue(value string) string {
	var b strings.Builder
	b.Grow(len(value) + 2)
	b.WriteByte('\'')
	for _, r := range value {
		if r == '\'' || r == '\\' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('\'')
	return b.String()
}

// pgClientParams are connection parameters handled by the driver on this host. They select local
// files or replace the destination's own host and credentials, so a destination can't set them.
var pgClientParams = map[string]bool{
	"host": true, "hostaddr": true, "port": true, "user": true, "password": true, "database": true, "dbname": true,
	"passfile": true, "service": true, "servicefile": true,
	"sslcert": true, "sslkey": true, "sslrootcert": true,
	"krbspn": true, "krbsrvname": true,
}

func checkPgParameters(params map[string]string) error {
	for name, value := range params {
		if name == "sslrootcert" && value == "system" {
			// the system CA pool, not a file
			continue
		}
		if name == "sslrootcert" {
			// with a CA file, sslmode=require checked the server too: sslServerCA does that only in the verify modes
			return errors.New("connection parameter \"sslrootcert\" can't be set to a file: put the content of the file in \"sslServerCA\" and set \"sslMode\" to verify-ca or verify-full")
		}
		if pgClientParams[strings.ToLower(name)] {
			return fmt.Errorf("connection parameter %q can't be set in \"parameters\"", name)
		}
	}
	return nil
}

// pgNoLocalFiles overrides the driver's defaults, which read a password file and client
// certificates from this host's home directory or environment. sslrootcert (PGSSLROOTCERT) is not
// here on purpose: it only says which servers the deployment trusts, and an empty value would
// silently turn off the server verification it asks for.
var pgNoLocalFiles = []pgSetting{{"passfile", ""}, {"sslcert", ""}, {"sslkey", ""}}

// pgConnectionString builds a libpq keyword/value connection string from the given settings in order, followed by the
// extra parameters in name order. Every value is quoted; a parameter name that is not a plain identifier, or a value
// with a NUL byte (which libpq cannot carry), is an error.
func pgConnectionString(settings []pgSetting, params map[string]string) (string, error) {
	names := make([]string, 0, len(params))
	for name := range params {
		names = append(names, name)
	}
	sort.Strings(names)
	all := append([]pgSetting{}, pgNoLocalFiles...)
	if params["sslmode"] == "disable" {
		if params["sslrootcert"] == "system" {
			// the driver would turn TLS on, against sslmode
			return "", errors.New("sslrootcert=system can't be used with sslmode=disable")
		}
		// with PGSSLROOTCERT=system the driver would turn TLS on, against the destination's setting
		all = append(all, pgSetting{"sslrootcert", ""})
	}
	all = append(all, settings...)
	for _, name := range names {
		all = append(all, pgSetting{Name: name, Value: params[name]})
	}
	parts := make([]string, 0, len(all))
	for _, s := range all {
		if !pgParamName.MatchString(s.Name) {
			return "", fmt.Errorf("invalid connection parameter name %q", s.Name)
		}
		if strings.ContainsRune(s.Value, 0) {
			return "", fmt.Errorf("connection parameter %q contains a NUL character", s.Name)
		}
		parts = append(parts, s.Name+"="+quotePgValue(s.Value))
	}
	return strings.Join(parts, " "), nil
}

// parsePgConfig parses a connection string. The error of the driver repeats the string, and hides a password only up to
// the first quote in it, so the string is taken out and the reason is kept.
func parsePgConfig(connectionString string) (*pgx.ConnConfig, error) {
	config, err := pgx.ParseConfig(connectionString)
	if err == nil {
		return config, nil
	}
	var parseErr *pgconn.ParseConfigError
	if !errors.As(err, &parseErr) {
		return nil, errors.New("invalid connection settings")
	}
	safe := *parseErr
	safe.ConnString = "connection settings"
	return nil, &safe
}

// pgConnector does what sql.Open("pgx", connectionString) does, with the errors of parsePgConfig. It parses the string
// for every connection, so that a replaced CA file of the deployment (PGSSLROOTCERT) is read again.
type pgConnector struct {
	connectionString string
}

func (c pgConnector) Connect(ctx context.Context) (driver.Conn, error) {
	config, err := parsePgConfig(c.connectionString)
	if err != nil {
		return nil, err
	}
	return stdlib.GetConnector(*config).Connect(ctx)
}

func (c pgConnector) Driver() driver.Driver {
	return stdlib.GetDefaultDriver()
}
