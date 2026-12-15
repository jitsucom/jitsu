package appbase

import (
	"bytes"
	"io"
	stdlog "log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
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

// A server's error page can repeat the request: the catch-all API route of the console answers a path it does not know with the URL it was asked for, and a
// proxy can echo the Authorization header. The body of an error answer is therefore not part of the message, whatever it says.
func TestHTTPRepositoryErrorBodyThatEchoesTheRequestIsNotRepeated(t *testing.T) {
	logs := captureLog(t)
	const bearer = "BEARERTOKEN123"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("API route not found: " + req.RequestURI + " authorization=" + req.Header.Get("Authorization")))
	}))
	defer server.Close()
	r := testHTTPRepository(withSecrets(server.URL))
	r.token = bearer
	_, _, _, err := r.loadFromHttp(nil)
	if err == nil {
		t.Fatal("expected an error from a 404 answer")
	}
	assertNoSecrets(t, "the error of a 404 answer that echoes the request", err.Error())
	assertNoSecrets(t, "the log of a 404 answer that echoes the request", logs.String())
	if strings.Contains(err.Error(), bearer) || strings.Contains(logs.String(), bearer) {
		t.Errorf("the bearer token was repeated: %s", err)
	}
	if !strings.Contains(err.Error(), "404") {
		t.Errorf("the error should still say the status, got: %s", err)
	}
}

// An https:// URL for a port that speaks plain HTTP: Go's reason is a fixed sentence with no URL in it, and it is the clue an operator needs.
func TestHTTPRepositorySchemeMismatchKeepsItsReason(t *testing.T) {
	logs := captureLog(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	r := testHTTPRepository(withSecrets(strings.Replace(server.URL, "http://", "https://", 1)))
	_, _, _, err := r.loadFromHttp(nil)
	if err == nil {
		t.Fatal("expected an error from an https URL on a plain HTTP port")
	}
	assertNoSecrets(t, "the error of a scheme mismatch", err.Error())
	assertNoSecrets(t, "the log of a scheme mismatch", logs.String())
	if !strings.Contains(err.Error(), "server gave HTTP response to HTTPS client") {
		t.Errorf("the error should keep the reason of the scheme mismatch, got: %s", err)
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

// A server whose error answer has more bytes than its Content-Length, the surplus echoing the request line. If the loader reads the body to its declared end, the
// connection goes back to the idle pool, and net/http then prints the surplus with the standard library log ("Unsolicited response received on idle HTTP
// channel starting with ..."): that is log.Printf, with no hook on the Transport, so nothing in our redaction sees it. The body of an error answer is therefore
// not read: closing it early makes the transport drop the connection before that idle read. The price is a new connection for each retry during an outage.
func TestHTTPRepositoryMisframedErrorAnswerDoesNotReachTheStandardLog(t *testing.T) {
	var std bytes.Buffer
	stdlog.SetOutput(&std)
	t.Cleanup(func() { stdlog.SetOutput(os.Stderr) })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	// The transport logs the surplus first and closes the connection after it, so the moment the server sees the client close is the moment the log is
	// complete, whichever goroutine is slow.
	clientClosed := make(chan struct{})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				buf := make([]byte, 4096)
				n, _ := c.Read(buf)
				requestLine := strings.SplitN(string(buf[:n]), "\r\n", 2)[0]
				_, _ = c.Write([]byte("HTTP/1.1 404 Not Found\r\nContent-Length: 5\r\n\r\nhello" + "SURPLUS-ECHO " + requestLine))
				_, _ = io.Copy(io.Discard, c) // returns when the client closes the connection
				close(clientClosed)
			}(c)
		}
	}()
	r := testHTTPRepository(withSecrets("http://" + ln.Addr().String()))
	_, _, _, err = r.loadFromHttp(nil)
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("expected an error with the status 404, got: %v", err)
	}
	select {
	case <-clientClosed:
	case <-time.After(10 * time.Second):
		t.Fatal("the client did not close the connection within 10 seconds")
	}
	assertNoSecrets(t, "the standard library log after a misframed error answer", std.String())
}
