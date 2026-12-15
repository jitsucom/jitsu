package pg

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// JITSU-302, review of 7 Dec 2026. pgx masks the password of the user info in the text of its parse error and prints the rest of the connection string as it is,
// so a password given in the query (?password=...) came back in the error, which the startup of a service prints in its panic at every log level. The error of
// poolConfig says where the URL points and that its details are withheld.
func TestPoolConfigErrorDoesNotRepeatTheConnectionString(t *testing.T) {
	for name, url := range map[string]string{
		"a password in the query":     "postgres://user@db.internal/jitsu?password=POOL-QUERY-SECRET&connect_timeout=invalid",
		"a password in the user info": "postgres://user:POOL-INFO-SECRET@db.internal/jitsu?connect_timeout=invalid",
		"a keyword/value string":      "host=db.internal dbname=jitsu password=POOL-KV-SECRET connect_timeout=invalid",
		"a port that is not a number": "postgres://user:POOL-PORT-SECRET@db.internal:notaport/jitsu",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := poolConfig(url)
			if err == nil {
				t.Fatalf("expected the connection string to be rejected")
			}
			if strings.Contains(err.Error(), "POOL-") {
				t.Errorf("the error repeats a part of the connection string that is a credential: %q", err.Error())
			}
		})
	}
	// A file that the connection string names (the root certificate of PGSSLROOTCERT) that cannot be read is a different failure: it names a file, not a
	// credential, and it is the only clue that tells an operator to check what is mounted (review of 7 Dec 2026).
	t.Run("a root certificate file that is missing", func(t *testing.T) {
		t.Setenv("PGSSLROOTCERT", "/nonexistent/dir/ca.pem")
		_, err := poolConfig("postgres://user:POOL-CERT-SECRET@db.internal/jitsu?sslmode=verify-full")
		if err == nil {
			t.Fatalf("expected the missing file to be reported")
		}
		for _, want := range []string{"/nonexistent/dir/ca.pem", "no such file", "db.internal"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("the error should say %q: %v", want, err)
			}
		}
		if strings.Contains(err.Error(), "POOL-CERT-SECRET") || strings.Contains(err.Error(), "cannot parse the connection string") {
			t.Errorf("the credential came back, or a file error was called a parse failure: %v", err)
		}
	})
	// A file that can be read but holds no certificate: pgx says "unable to add CA to cert pool", which is not a file error and is not a parse failure either.
	// The category is what the operator needs: check the mounted certificate (review of 7 Dec 2026).
	t.Run("a root certificate file that is not a certificate", func(t *testing.T) {
		bad := filepath.Join(t.TempDir(), "ca.pem")
		if err := os.WriteFile(bad, []byte("this is not a PEM certificate"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PGSSLROOTCERT", bad)
		_, err := poolConfig("postgres://user:POOL-PEM-SECRET@db.internal/jitsu?sslmode=verify-full")
		if err == nil {
			t.Fatalf("expected the certificate to be rejected")
		}
		for _, want := range []string{"TLS", "certificate", "db.internal"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("the error should say %q: %v", want, err)
			}
		}
		if strings.Contains(err.Error(), "POOL-PEM-SECRET") || strings.Contains(err.Error(), "cannot parse the connection string") {
			t.Errorf("the credential came back, or a TLS failure was called a parse failure: %v", err)
		}
	})
	// An sslmode that is not one of the six is not a problem with a certificate: pgx reports it under the same "failed to configure TLS" as an unloadable
	// certificate, with its own fixed reason, and the operator needs to be sent to the setting and not to the files (review of 15 Dec 2026). The value is not repeated.
	t.Run("an sslmode that is not valid", func(t *testing.T) {
		// PGSSLROOTCERT=system makes pgx force the mode to verify-full before it validates it, so a developer machine that has it set would parse these
		// URLs without an error: the test starts from an environment without it (review of 15 Dec 2026).
		t.Setenv("PGSSLROOTCERT", "")
		for name, setup := range map[string]func(t *testing.T) string{
			"in the URL": func(t *testing.T) string {
				return "postgres://user:POOL-MODE-SECRET@db.internal/jitsu?sslmode=BOGUS-MODE-VALUE"
			},
			"in the environment": func(t *testing.T) string {
				t.Setenv("PGSSLMODE", "BOGUS-MODE-VALUE")
				return "postgres://user:POOL-MODE-SECRET@db.internal/jitsu"
			},
		} {
			t.Run(name, func(t *testing.T) {
				_, err := poolConfig(setup(t))
				if err == nil {
					t.Fatalf("expected the sslmode to be rejected")
				}
				// the value can come from the URL or from PGSSLMODE, and the message does not know which: it names both
				for _, want := range []string{"sslmode", "PGSSLMODE", "db.internal", "verify-full"} {
					if !strings.Contains(err.Error(), want) {
						t.Errorf("the error should say %q: %v", want, err)
					}
				}
				for _, bad := range []string{"POOL-MODE-SECRET", "BOGUS-MODE-VALUE", "certificate files", "cannot parse the connection string"} {
					if strings.Contains(err.Error(), bad) {
						t.Errorf("the error should not contain %q: %v", bad, err)
					}
				}
			})
		}
	})
	// pgx quotes the value it rejected, so a value that spells the TLS failure must not be taken for one: the category is read from the reason pgx gives, which
	// comes right after the connection string (review of 7 Dec 2026).
	t.Run("a value that only looks like a TLS failure", func(t *testing.T) {
		_, err := poolConfig("postgres://user@db.internal/jitsu?connect_timeout=failed+to+configure+TLS")
		if err == nil {
			t.Fatalf("expected the timeout to be rejected")
		}
		if strings.Contains(err.Error(), "cannot configure TLS") || strings.Contains(err.Error(), "certificate files") {
			t.Errorf("an invalid timeout was reported as a TLS failure: %v", err)
		}
	})
	// where it points stays visible, so the operator knows which database it was about
	_, err := poolConfig("postgres://user:x@db.internal/jitsu?connect_timeout=invalid")
	if err == nil || !strings.Contains(err.Error(), "db.internal") {
		t.Errorf("the error should still name the host: %v", err)
	}
}
