package pg

import (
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
	// where it points stays visible, so the operator knows which database it was about
	_, err := poolConfig("postgres://user:x@db.internal/jitsu?connect_timeout=invalid")
	if err == nil || !strings.Contains(err.Error(), "db.internal") {
		t.Errorf("the error should still name the host: %v", err)
	}
}
