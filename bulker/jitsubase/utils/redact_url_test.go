package utils

import (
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
	} {
		got := RedactedURL(in)
		if got != want {
			t.Errorf("RedactedURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRedactedURLSaysNothingAboutWhatItCannotParse(t *testing.T) {
	for _, in := range []string{"host:6379", "://s3cr3t@x", "redis://:s3cr3t@[::1", "%zz s3cr3t", ""} {
		got := RedactedURL(in)
		if strings.Contains(got, "s3cr3t") || strings.Contains(got, "@") {
			t.Errorf("RedactedURL(%q) = %q: part of the input came back", in, got)
		}
	}
}
