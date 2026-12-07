package app

import (
	"strings"
	"testing"

	"github.com/gomodule/redigo/redis"
	"github.com/jitsucom/bulker/jitsubase/utils"
)

// JITSU-302, review of 7 Dec 2026. These run the REAL redigo against URLs it rejects before it opens a connection. Its errors are plain text that quotes the part of
// the URL it did not like (invalid database: <the path>, invalid redis URL scheme: <scheme>), and net/url quotes the rejected port, so a password typed in the wrong
// place came back in the error that a startup prints in its panic. If redigo changes the wording, these turn red instead of leaking quietly.
func TestRedisDialErrorsDoNotRepeatTheURL(t *testing.T) {
	for name, tc := range map[string]struct{ url, secret string }{
		"a credential in the path":   {"redis:///:DIAL-PATH-SECRET@cache.internal", "DIAL-PATH-SECRET"},
		"a credential as the port":   {"redis://host:DIAL-PORT-SECRET/1", "DIAL-PORT-SECRET"},
		"a credential as the scheme": {"dial-scheme-secret://host/1", "dial-scheme-secret"},
		"a secret as the database":   {"redis://host/DIAL-DB-SECRET", "DIAL-DB-SECRET"},
		"a password and a bad port":  {"redis://:DIAL-INFO-SECRET@127.0.0.1:notaport/1", "DIAL-INFO-SECRET"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := redis.DialURL(tc.url)
			if err == nil {
				t.Fatalf("expected redigo to reject %q", tc.url)
			}
			if !strings.Contains(strings.ToLower(err.Error()), strings.ToLower(tc.secret)) {
				t.Skipf("redigo no longer quotes this part of the URL (%v): nothing to strip", err)
			}
			got := utils.ErrorWithoutURL(err)
			if got == nil || strings.Contains(strings.ToLower(got.Error()), strings.ToLower(tc.secret)) {
				t.Errorf("the error repeats a part of the URL that is a credential: %v", got)
			}
		})
	}
	// what happens on the network is not about the URL and stays readable
	_, err := redis.DialURL("redis://:DIAL-NET-SECRET@127.0.0.1:1/0")
	if err == nil {
		t.Fatalf("nothing listens on port 1")
	}
	got := utils.ErrorWithoutURL(err)
	if got == nil || strings.Contains(got.Error(), "DIAL-NET-SECRET") || !strings.Contains(got.Error(), "refused") {
		t.Errorf("a refused connection should stay readable and hold no credential: %v", got)
	}
}
