package app

import (
	"strings"
	"testing"
)

// JITSU-302: the Redis URL is a credential when it carries a password (redis://:password@host). Creating the source logs where it points, at debug level,
// and nothing else of it, whether or not the server answers (found 7 Dec 2026).
func TestRedisConfigurationSourceDoesNotLogThePasswordOfItsURL(t *testing.T) {
	buf := captureLogs(t)
	// nothing listens on port 1: the constructor logs, fails to load and returns an error, quickly
	_, err := NewRedisConfigurationSource(&Config{ConfigSource: "redis://:REDIS-URL-SECRET-VALUE@127.0.0.1:1/2?x=REDIS-QUERY-SECRET"})
	if err == nil {
		t.Fatalf("expected the source to fail to load without a server")
	}
	logged := buf.String()
	for _, secret := range []string{"REDIS-URL-SECRET-VALUE", "REDIS-QUERY-SECRET"} {
		if strings.Contains(logged, secret) {
			t.Errorf("a part of the Redis URL that is a credential reached the logs: %q\n%s", secret, logged)
		}
	}
	if !strings.Contains(logged, "Creating RedisConfigurationSource") || !strings.Contains(logged, "127.0.0.1:1") {
		t.Errorf("the log should still say which server it points to:\n%s", logged)
	}
}
