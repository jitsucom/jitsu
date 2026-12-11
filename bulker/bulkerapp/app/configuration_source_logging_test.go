package app

import (
	"strings"
	"testing"

	"github.com/jitsucom/bulker/jitsubase/appbase"
)

// JITSU-302, review of 7 Dec 2026. The error of InitConfigurationSource ends in the startup panic of appbase ("failed to start app: ..."), at every log
// level, so it must not repeat the configured source: a Redis or Postgres URL carries its password, and an unsupported source can be anything that was typed.
func TestInitConfigurationSourceDoesNotRepeatTheSourceInItsError(t *testing.T) {
	for name, tc := range map[string]struct{ source, secret string }{
		// nothing listens on port 1: the Redis source fails to load, quickly
		"redis, connection refused": {"redis://:START-REDIS-SECRET@127.0.0.1:1/2?x=START-QUERY-SECRET", "START-"},
		// a URL that does not parse: the Postgres pool is not created and the process is not asked to exit
		// url.Parse puts the whole URL into its own error text
		"redis, not parsable": {"redis://:START-REDIS-BAD-SECRET@127.0.0.1:notaport/2", "START-REDIS-BAD-SECRET"},
		// pgx masks the password of the user info in its own message, and leaves a password given in the query as it is
		"postgres, password in the query": {"postgres://user@127.0.0.1/db?password=START-PG-QUERY-SECRET&connect_timeout=invalid", "START-PG-QUERY-SECRET"},
		"postgres, not parsable":          {"postgres://user:START-PG-SECRET@127.0.0.1:notaport/db", "START-PG-SECRET"},
		"an unsupported scheme":           {"mysql://user:START-MYSQL-SECRET@db.internal/jitsu", "START-MYSQL-SECRET"},
	} {
		t.Run(name, func(t *testing.T) {
			captureLogs(t)
			config := &Config{ConfigSource: tc.source}
			config.AppSetting = &appbase.AppSettings{Name: "bulker", EnvPrefix: "BULKER"}

			_, err := InitConfigurationSource(config)

			if err == nil {
				t.Fatalf("expected the source to fail")
			}
			// the driver of Postgres masks the password in its own message (xxxxxx), so the check is for the secret, not for the "@" of a URL
			if strings.Contains(err.Error(), tc.secret) {
				t.Errorf("the error repeats a part of the configured source that is a credential: %q", err.Error())
			}
		})
	}
}
