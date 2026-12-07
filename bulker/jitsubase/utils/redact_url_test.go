package utils

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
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
		"redis:///:s3cr3t@host/1", "redis://host/:s3cr3t@x/1", "redis:////s3cr3t", "redis:///s3cr3t"} {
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
	} {
		got := ErrorWithoutURL(err)
		if got == nil || strings.Contains(got.Error(), "s3cr3t") || strings.Contains(got.Error(), "@") {
			t.Errorf("%s: the URL came back: %v", name, got)
		}
		if !strings.Contains(got.Error(), "invalid port") {
			t.Errorf("%s: the reason should stay: %v", name, got)
		}
	}
	if ErrorWithoutURL(nil) != nil {
		t.Errorf("no error stays no error")
	}
	plain := errors.New("connection refused")
	if ErrorWithoutURL(plain) != plain {
		t.Errorf("an error that is not a url error is returned as it is")
	}
}
