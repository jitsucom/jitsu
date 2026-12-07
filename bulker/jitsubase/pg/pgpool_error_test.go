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
	// where it points stays visible, so the operator knows which database it was about
	_, err := poolConfig("postgres://user:x@db.internal/jitsu?connect_timeout=invalid")
	if err == nil || !strings.Contains(err.Error(), "db.internal") {
		t.Errorf("the error should still name the host: %v", err)
	}
}
