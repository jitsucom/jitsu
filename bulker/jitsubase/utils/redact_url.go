package utils

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

const urlWithheld = "(url withheld: it could not be parsed)"

// RedactedURL is what a log may say about a connection URL: where it points (scheme, host, port, path or database number) and nothing that is a way in. The
// user info (redis://:password@host, postgres://user:password@host/db), the query (?password=..., ?token=...) and the fragment are dropped, and a text that does
// not parse as a URL is not repeated at all, because it may be a password or a secret that was typed in the wrong place. An empty host is a URL too (redigo
// reads redis://:password@/1 as localhost, port 6379, database 1), and is shown as such: redis:///1.
func RedactedURL(raw string) string {
	u, err := url.Parse(raw)
	// "scheme://" is required: without it "secret:password@x" parses as the scheme "secret" with an opaque rest, and the scheme would come back
	if err != nil || u.Scheme == "" || u.Opaque != "" || !strings.Contains(raw, "://") {
		return urlWithheld
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path}).String()
}

// ErrorWithoutURL returns the error without the URL that net/url put into its text: a *url.Error reads `parse "redis://:password@host:x": invalid port`, and
// whoever logs it repeats the password. What stays is the operation and the reason. An error that is not a *url.Error (also nil) is returned as it is.
func ErrorWithoutURL(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return fmt.Errorf("%s: %w", urlErr.Op, urlErr.Err)
	}
	return err
}
