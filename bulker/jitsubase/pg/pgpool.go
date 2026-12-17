package pg

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jitsucom/bulker/jitsubase/utils"
)

// PoolOption customises the pgxpool.Config before the pool is constructed.
type PoolOption func(*pgxpool.Config)

// WithStatementTimeout sets the server-side statement_timeout on every
// connection from the pool, bounding any single Exec/Query at `timeout`.
// On expiry Postgres cancels the query and returns an error (releasing the
// connection cleanly back to the pool) instead of letting a stuck server
// or lock wait block the caller indefinitely. A statement_timeout already
// present in the connection URL (operator override) wins — this option is
// a no-op in that case.
func WithStatementTimeout(timeout time.Duration) PoolOption {
	return func(cfg *pgxpool.Config) {
		if _, set := cfg.ConnConfig.RuntimeParams["statement_timeout"]; set {
			return
		}
		cfg.ConnConfig.RuntimeParams["statement_timeout"] = strconv.FormatInt(timeout.Milliseconds(), 10)
	}
}

// Match `schema=`/`search_path=` up to the next URL-param separator (`&`),
// fragment (`#`), whitespace, or env-placeholder (`$`). The old `[^$]+` was
// greedy and swallowed every subsequent query param into the schema name.
var schemaRegex = regexp.MustCompile(`(?:search_path|schema)=([^&#\s$]+)`)

// SchemaOf is the schema (search_path) that NewPGPool applies for a connection string, or "" if it sets none.
func SchemaOf(url string) string { return extractSchema(url) }

func extractSchema(url string) string {
	parts := schemaRegex.FindStringSubmatch(url)
	if len(parts) == 2 {
		return parts[1]
	} else {
		return ""
	}
}

// isTLSConfigFailure reads the reason pgx gives for a configuration it rejects: its text is "cannot parse `<connection string>`: <reason> (<cause>)", and the
// reason of a TLS failure is "failed to configure TLS". Once the cause is taken off, the text ENDS with the reason; the rejected value of an option can only be
// earlier in it (connect_timeout=failed+to+configure+TLS), so it cannot pass for one. The ConnString field is not used: it holds the string as it was given, the
// password included, while the text masks it.
func isTLSConfigFailure(err error) bool {
	var parseErr *pgconn.ParseConfigError
	if !errors.As(err, &parseErr) || parseErr.Unwrap() == nil {
		return false
	}
	withoutCause := strings.TrimSuffix(parseErr.Error(), " ("+parseErr.Unwrap().Error()+")")
	return strings.HasSuffix(withoutCause, "`: failed to configure TLS")
}

// isInvalidSSLMode reports the one TLS configuration failure that is not about a certificate: an sslmode (from the connection string or PGSSLMODE) that is not one
// of the six. pgx reports it under "failed to configure TLS", like an unloadable certificate, with a reason of its own that never contains the value it rejected.
// The reason is compared whole, so a value that spells it somewhere else cannot pass for it; and if pgx words it differently one day the error falls back to the
// certificate message, which a test of pgx's real answer (TestPoolConfigErrorDoesNotRepeatTheConnectionString) catches.
func isInvalidSSLMode(err error) bool {
	var parseErr *pgconn.ParseConfigError
	if !errors.As(err, &parseErr) || parseErr.Unwrap() == nil {
		return false
	}
	return isTLSConfigFailure(err) && parseErr.Unwrap().Error() == "sslmode is invalid"
}

func poolConfig(url string, opts ...PoolOption) (*pgxpool.Config, error) {
	pgCfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		// The text of pgx's error quotes the connection string: it masks the password of the user info and prints the rest as it is, so a password given in the
		// query (?password=...) came back, and the startup of a service prints this error in its panic at every log level. Say where the URL points.
		// A file that the connection string names (the root certificate of PGSSLROOTCERT, a client certificate) that cannot be read is a different failure: it
		// names a file, not a credential, and it is the only clue that tells an operator to check what is mounted.
		var pathErr *fs.PathError
		if errors.As(err, &pathErr) {
			return nil, fmt.Errorf("Unable to create postgres connection pool: cannot read a file named by the connection string %s: %s %s: %v\n", utils.RedactedURL(url), pathErr.Op, pathErr.Path, pathErr.Err)
		}
		// An sslmode that is not valid is also reported as a TLS failure, and sends the operator to the setting, not to the files; the value is not repeated.
		// It can come from the connection string or from PGSSLMODE when the string has none, and the error cannot tell which, so it names both.
		if isInvalidSSLMode(err) {
			return nil, fmt.Errorf("Unable to create postgres connection pool: the sslmode of the connection string %s, or of the PGSSLMODE environment variable, is not valid (use disable, allow, prefer, require, verify-ca or verify-full)\n", utils.RedactedURL(url))
		}
		// A certificate file that exists and does not load (invalid PEM, a key that does not match): pgx reports it as a TLS configuration failure, and the
		// category is what the operator needs, to replace what is mounted. The text itself is not repeated.
		if isTLSConfigFailure(err) {
			return nil, fmt.Errorf("Unable to create postgres connection pool: cannot configure TLS from the connection string %s (check the certificate files it names)\n", utils.RedactedURL(url))
		}
		return nil, fmt.Errorf("Unable to create postgres connection pool: cannot parse the connection string %s (details withheld)\n", utils.RedactedURL(url))
	}
	// pgx forwards unknown URL query params to the server in the startup
	// packet. Prisma-style `?schema=` is not a real server setting, so
	// Postgres aborts the connection with SQLSTATE 42704 unless it's dropped.
	delete(pgCfg.ConnConfig.RuntimeParams, "schema")
	schema := extractSchema(url)
	if schema != "" {
		pgCfg.ConnConfig.RuntimeParams["search_path"] = schema
		pgCfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			_, err := conn.Exec(ctx, fmt.Sprintf("SET search_path TO '%s'", schema))
			return err
		}
	}
	for _, opt := range opts {
		opt(pgCfg)
	}
	return pgCfg, nil
}

func NewPGPool(url string, opts ...PoolOption) (*pgxpool.Pool, error) {
	pgCfg, err := poolConfig(url, opts...)
	if err != nil {
		return nil, err
	}
	dbpool, err := pgxpool.NewWithConfig(context.Background(), pgCfg)
	if err != nil {
		return nil, fmt.Errorf("Unable to create postgres connection pool: %v\n", err)
	}
	return dbpool, nil
}
