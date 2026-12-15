package utils

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

// JITSU-302: a connection URL can carry a password (redis://:password@host, postgres://user:password@host/db) or a token in its query. RedactedURL is what a
// log may say about one: where it points, never how to log in.
func TestRedactedURLKeepsOnlyWhereItPoints(t *testing.T) {
	for in, want := range map[string]string{
		"redis://:s3cr3t@redis.internal:6379/2":                     "redis://redis.internal:6379/2",
		"rediss://user:s3cr3t@redis.internal:6380":                  "rediss://redis.internal:6380",
		"postgres://admin:s3cr3t@db.internal/jitsu?sslmode=require": "postgres://db.internal/jitsu",
		"redis://redis.internal:6379/0?password=s3cr3t":             "redis://redis.internal:6379/0",
		"redis://:p%40ss%3Aword%2F@h:1/3#frag":                      "redis://h:1/3",
		"redis://127.0.0.1:6379":                                    "redis://127.0.0.1:6379",
		// redigo accepts an empty host: it connects to localhost:6379, with the database of the path (review of 7 Dec 2026)
		"redis://:example@/1":  "redis:///1",
		"rediss://u:s3cr3t@/0": "rediss:///0",
		// redigo takes the database from the digits after the LAST slash (/(\\d*)\\z), so what precedes it is not part of the endpoint: keep host and database,
		// drop the rest (review of 7 Dec 2026)
		"redis://cache.internal/namespace/1": "redis://cache.internal/1",
		"valkeys://h:1/2":                    "valkeys://h:1/2",
		"redis://h/ns/":                      "redis://h",
		"redis://h:6379/15":                  "redis://h:6379/15",
		"redis:///:s3cr3t@host/1":            "redis:///1",
		"redis://host/:s3cr3t@x/1":           "redis://host/1",
	} {
		got := RedactedURL(in)
		if got != want {
			t.Errorf("RedactedURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRedactedURLSaysNothingAboutWhatItCannotParse(t *testing.T) {
	for _, in := range []string{"host:6379", "://s3cr3t@x", "redis://:s3cr3t@[::1", "%zz s3cr3t", "", "s3cr3t:password@x", "s3cr3t", "jdbc:s3cr3t",
		// credentials that sit in the PATH, with an empty host or with a host (review of 7 Dec 2026): the path is printed, so it must not carry any
		"redis:////s3cr3t", "redis:///s3cr3t", "redis://host/s3cr3t", "valkey://host/s3cr3t/x",
	} {
		got := RedactedURL(in)
		if strings.Contains(got, "s3cr3t") || strings.Contains(got, "@") {
			t.Errorf("RedactedURL(%q) = %q: part of the input came back", in, got)
		}
	}
}

// net/url puts the whole URL into the text of its own errors: parse "redis://:password@host:x": invalid port ":x" after host. A dial that fails to parse its
// URL therefore carries the password up to whoever logs the error (review of 7 Dec 2026).
func TestErrorWithoutURLDropsTheURLAndKeepsTheReason(t *testing.T) {
	_, parseErr := url.Parse("redis://:s3cr3t@127.0.0.1:notaport/2")
	if parseErr == nil || !strings.Contains(parseErr.Error(), "s3cr3t") {
		t.Fatalf("the test needs an error that quotes its URL, got %v", parseErr)
	}
	for name, err := range map[string]error{
		"the url error": parseErr,
		"a wrapped one": fmt.Errorf("dial: %w", parseErr),
		"wrapped twice": fmt.Errorf("pool: %w", fmt.Errorf("dial: %w", parseErr)),
		// redigo's own validation errors are plain text that quotes the part of the URL it rejected
		"an invalid database": fmt.Errorf("invalid database: %s", ":s3cr3t@cache.internal"),
		"an invalid scheme":   fmt.Errorf("invalid redis URL scheme: %s", "s3cr3t"),
		"wrapped plain one":   fmt.Errorf("dial: %w", fmt.Errorf("invalid database: %s", ":s3cr3t@cache.internal")),
	} {
		got := ErrorWithoutURL(err)
		if got == nil || strings.Contains(got.Error(), "s3cr3t") || strings.Contains(got.Error(), "@") {
			t.Errorf("%s: the URL came back: %v", name, got)
		}
		// what net/url rejects is quoted in its reason too (invalid port ":s3cr3t"), so a failed parse says only that it failed
		if !strings.Contains(got.Error(), "details withheld") {
			t.Errorf("%s: expected the fixed phrase: %v", name, got)
		}
	}
	// What may pass is decided by what an error IS, not by what it says: a typed network failure (refused, timed out, no such host) holds no credential. An
	// error of a request that was made keeps its operation and that reason, and loses its URL.
	refused := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	if got := ErrorWithoutURL(&url.Error{Op: "Get", URL: "https://:s3cr3t@host/x", Err: refused}); got == nil || strings.Contains(got.Error(), "s3cr3t") || !strings.Contains(got.Error(), "connection refused") {
		t.Errorf("a failed request keeps its reason and loses its URL: %v", got)
	}
	if got := ErrorWithoutURL(refused); got != error(refused) {
		t.Errorf("a typed network error is returned as it is: %v", got)
	}
	if ErrorWithoutURL(nil) != nil {
		t.Errorf("no error stays no error")
	}
	// A server that answers a TLS client in plaintext (a rediss:// URL for a port that speaks plain Redis) makes Go return a tls.RecordHeaderError. It is neither a
	// net.Error nor a verification error, and it is what tells an operator to check the scheme or the port (review of 7 Dec 2026).
	for name, err := range map[string]error{
		"the handshake error":          plaintextRecord(t),
		"wrapped in a dial error":      fmt.Errorf("dial: %w", plaintextRecord(t)),
		"as a pointer, in a url error": &url.Error{Op: "Get", URL: "https://:s3cr3t@host/", Err: plaintextRecord(t)},
	} {
		got := ErrorWithoutURL(err)
		if got == nil || strings.Contains(got.Error(), "s3cr3t") || !strings.Contains(got.Error(), "TLS") || strings.Contains(got.Error(), "URL is not valid") {
			t.Errorf("%s: expected a TLS diagnostic that says to check the scheme and the port: %v", name, got)
		}
	}
	// anything else is unknown: a reply of the server can quote the arguments it was sent (unknown command 'AUTH', with args beginning with: '<password>'),
	// and redigo quotes a URL it calls opaque. They become a fixed phrase, whatever they say.
	for name, err := range map[string]error{
		"a reply of the server":  errors.New("ERR unknown command 'AUTH', with args beginning with: 's3cr3t'"),
		"an opaque URL":          errors.New("invalid redis URL, url is opaque: redis:s3cr3t"),
		"an error nobody listed": fmt.Errorf("something new: %s", "s3cr3t"),
	} {
		got := ErrorWithoutURL(err)
		if got == nil || strings.Contains(got.Error(), "s3cr3t") || !strings.Contains(got.Error(), "details withheld") {
			t.Errorf("%s: expected the fixed phrase: %v", name, got)
		}
	}
}

// redigo runs Atoi on the database: digits that do not fit an int are rejected by it ("invalid database: <the path>"), and a regex that only checks "digits"
// would print an all-digit credential pasted into the path (review of 7 Dec 2026).
func TestRedactedURLWithholdsADatabaseThatDoesNotFitAnInt(t *testing.T) {
	for _, in := range []string{"redis:///1234567890123456789012345", "redis://host/99999999999999999999999", "rediss://h:1/18446744073709551616"} {
		if got := RedactedURL(in); got != urlWithheld {
			t.Errorf("RedactedURL(%q) = %q, want it withheld", in, got)
		}
	}
	if got := RedactedURL("redis://h:1/2147483647"); got != "redis://h:1/2147483647" {
		t.Errorf("the largest database that fits is shown, got %q", got)
	}
}

// An https:// URL for a port that speaks plain HTTP: net/http reports a fixed sentence (http.ErrSchemeMismatch) inside a url.Error that quotes the URL. The
// sentence is the clue, the URL is not.
func TestErrorWithoutURLKeepsTheReasonOfASchemeMismatch(t *testing.T) {
	err := &url.Error{Op: "Get", URL: "https://deploy:s3cretpassword@config.internal:8080/config?token=TOPSECRETTOKEN", Err: http.ErrSchemeMismatch}
	got := ErrorWithoutURL(err)
	if got == nil || !strings.Contains(got.Error(), "server gave HTTP response to HTTPS client") {
		t.Fatalf("the reason of the scheme mismatch should be kept, got: %v", got)
	}
	for _, secret := range []string{"s3cretpassword", "TOPSECRETTOKEN", "config.internal"} {
		if strings.Contains(got.Error(), secret) {
			t.Errorf("the message repeats %q: %v", secret, got)
		}
	}
}

// plaintextRecord is the error Go returns when the first record a TLS client reads does not look like TLS at all: crypto/tls sets Conn for that case, and only
// for it ("the case that a client sent an initial handshake that didn't look like TLS").
func plaintextRecord(t *testing.T) tls.RecordHeaderError {
	t.Helper()
	a, b := net.Pipe()
	t.Cleanup(func() { _ = a.Close(); _ = b.Close() })
	return tls.RecordHeaderError{Msg: "first record does not look like a TLS handshake", Conn: a}
}

// serveBytes answers the first thing a client sends with these bytes and then waits for the client to hang up.
func serveBytes(t *testing.T, payload []byte) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				buf := make([]byte, 4096)
				_, _ = c.Read(buf)
				_, _ = c.Write(payload)
				_, _ = c.Read(buf)
			}(c)
		}
	}()
	return ln.Addr().String()
}

// A tls.RecordHeaderError is not always "this is not a TLS server": an oversized record on a record header that does look like TLS comes from a server or a proxy
// that speaks TLS badly, and the advice to check the scheme and the port would send an operator the wrong way (review of 15 Dec 2026). Real connections, because it is
// what crypto/tls does that decides which of the two it is.
func TestErrorWithoutURLSaysWhichKindOfBadTLSRecordItWas(t *testing.T) {
	dial := func(payload []byte) error {
		_, err := tls.DialWithDialer(&net.Dialer{Timeout: 3 * time.Second}, "tcp", serveBytes(t, payload), &tls.Config{InsecureSkipVerify: true})
		return err
	}
	for name, payload := range map[string][]byte{
		"a Redis without TLS": []byte("-ERR unknown command\r\n"),
		"an HTTP server":      []byte("HTTP/1.1 400 Bad Request\r\n\r\n"),
	} {
		got := ErrorWithoutURL(dial(payload))
		if got == nil || !strings.Contains(got.Error(), "did not answer with TLS") {
			t.Errorf("%s: a server that does not speak TLS should get the scheme and port hint, got: %v", name, got)
		}
	}
	for name, payload := range map[string][]byte{
		"a handshake record that is too long": {0x16, 0x03, 0x03, 0xff, 0xff, 0, 0, 0},
		"an alert record that is too long":    {0x15, 0x03, 0x03, 0xff, 0xff, 0, 0, 0},
	} {
		got := ErrorWithoutURL(dial(payload))
		if got == nil || strings.Contains(got.Error(), "did not answer with TLS") || strings.Contains(got.Error(), "scheme") {
			t.Errorf("%s: a server that speaks TLS badly must not be told to check the scheme and the port, got: %v", name, got)
		}
		if got == nil || !strings.Contains(got.Error(), "invalid TLS record") {
			t.Errorf("%s: expected a fixed invalid TLS record diagnostic, got: %v", name, got)
		}
	}
}
