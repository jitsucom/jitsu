package appbase

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	log "github.com/sirupsen/logrus"
)

// JITSU-302: the URL of an HTTP configuration source can carry a password (user:password@) and a token in its query, and what the loader says about a failed
// load goes to the log at ERROR (AbstractRepository.refresh). None of it may say them.
const (
	testURLPassword = "s3cretpassword"
	testURLToken    = "TOPSECRETTOKEN"
)

func testHTTPRepository(rawURL string) *HTTPRepository[int] {
	return &HTTPRepository[int]{
		AbstractRepository: NewAbstractRepository[int]("http-repository-test", nil, nil, 1, 0, ""),
		url:                rawURL,
		tagHeader:          HTTPTagETag,
	}
}

func withSecrets(base string) string {
	u := strings.Replace(base, "://", "://deploy:"+testURLPassword+"@", 1)
	return u + "/config?token=" + testURLToken + "&env=prod"
}

func assertNoSecrets(t *testing.T, what, text string) {
	t.Helper()
	for _, secret := range []string{testURLPassword, testURLToken} {
		if strings.Contains(text, secret) {
			t.Errorf("%s repeats %q: %s", what, secret, text)
		}
	}
}

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	logger := log.StandardLogger()
	prevOut, prevLevel := logger.Out, logger.GetLevel()
	logger.SetOutput(&buf)
	logger.SetLevel(log.DebugLevel)
	t.Cleanup(func() {
		logger.SetOutput(prevOut)
		logger.SetLevel(prevLevel)
	})
	return &buf
}

func TestHTTPRepositoryRefusedConnectionDoesNotRepeatTheURLSecrets(t *testing.T) {
	logs := captureLog(t)
	// nothing listens on port 1: the dial is refused
	r := testHTTPRepository(withSecrets("http://127.0.0.1:1"))
	_, _, _, err := r.loadFromHttp(nil)
	if err == nil {
		t.Fatal("expected an error from a refused connection")
	}
	assertNoSecrets(t, "the error of a refused connection", err.Error())
	assertNoSecrets(t, "the log of a refused connection", logs.String())
	// the clue an operator needs is still there: where it pointed and what happened
	if !strings.Contains(err.Error(), "127.0.0.1:1") || !strings.Contains(strings.ToLower(err.Error()), "refused") {
		t.Errorf("the error should still say the host and that the connection was refused, got: %s", err)
	}
	// the debug line is written, so the capture works, and it does not say the secrets either
	if !strings.Contains(logs.String(), "Loading repository from") {
		t.Errorf("expected the debug line of the load in the captured log, got: %q", logs.String())
	}
}

func TestHTTPRepositoryBadStatusDoesNotRepeatTheURLSecrets(t *testing.T) {
	logs := captureLog(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("upstream failed"))
	}))
	defer server.Close()
	r := testHTTPRepository(withSecrets(server.URL))
	_, _, _, err := r.loadFromHttp(nil)
	if err == nil {
		t.Fatal("expected an error from a 500 answer")
	}
	assertNoSecrets(t, "the error of a 500 answer", err.Error())
	assertNoSecrets(t, "the log of a 500 answer", logs.String())
	if !strings.Contains(err.Error(), "500") {
		t.Errorf("the error should still say the status, got: %s", err)
	}
}

func TestHTTPRepositoryUnparsableURLDoesNotRepeatTheURLSecrets(t *testing.T) {
	logs := captureLog(t)
	// a port that is not a number: http.NewRequest rejects the URL and quotes it in its error
	r := testHTTPRepository(withSecrets("http://127.0.0.1:notaport"))
	_, _, _, err := r.loadFromHttp(nil)
	if err == nil {
		t.Fatal("expected an error from an unparsable URL")
	}
	assertNoSecrets(t, "the error of an unparsable URL", err.Error())
	assertNoSecrets(t, "the log of an unparsable URL", logs.String())
}

func TestHTTPRepositoryConditionalLoadDoesNotRepeatTheURLSecrets(t *testing.T) {
	logs := captureLog(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotModified)
	}))
	defer server.Close()
	r := testHTTPRepository(withSecrets(server.URL))
	// a load with a tag takes the other debug line (If-None-Match)
	_, _, modified, err := r.loadFromHttp("etag-1")
	if err != nil || modified {
		t.Fatalf("expected an unmodified answer, got modified=%v err=%v", modified, err)
	}
	r.tagHeader = HTTPTagLastModified
	_, _, _, _ = r.loadFromHttp(time.Now())
	assertNoSecrets(t, "the debug lines of a conditional load", logs.String())
	if !strings.Contains(logs.String(), "If-None-Match") || !strings.Contains(logs.String(), "If-Modified-Since") {
		t.Errorf("expected both conditional debug lines in the captured log, got: %q", logs.String())
	}
}
