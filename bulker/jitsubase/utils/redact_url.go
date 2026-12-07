package utils

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// redigo takes the database of a Redis URL from the digits after the LAST slash of its path (`/(\d*)\z`) and rejects any other non-empty path. What precedes
// that slash is not part of the endpoint.
var redisDatabaseSuffix = regexp.MustCompile(`/(\d*)\z`)

// the schemes redigo accepts for a Redis or Valkey server
var redisSchemes = map[string]bool{"redis": true, "rediss": true, "valkey": true, "valkeys": true}

const urlWithheld = "(url withheld: it could not be parsed)"

// RedactedURL is what a log may say about a connection URL: where it points (scheme, host, port, path or database number) and nothing that is a way in. The
// user info (redis://:password@host, postgres://user:password@host/db), the query (?password=..., ?token=...) and the fragment are dropped, and a text that does
// not parse as a URL is not repeated at all, because it may be a password or a secret that was typed in the wrong place. An empty host is a URL too (redigo
// reads redis://:password@/1 as localhost, port 6379, database 1), and is shown as such: redis:///1.
//
// The path is printed, so it may only say what a path can legitimately say. For a Redis or Valkey URL it is reduced to the database that redigo selects from it
// (redis://cache.internal/namespace/1 is host cache.internal, database 1), and a path that redigo would reject is withheld. For any other URL an "@" in the
// path is the user info of a URL that was written wrongly (postgres:///:password@host/db), and the URL is withheld.
func RedactedURL(raw string) string {
	u, err := url.Parse(raw)
	// "scheme://" is required: without it "secret:password@x" parses as the scheme "secret" with an opaque rest, and the scheme would come back
	if err != nil || u.Scheme == "" || u.Opaque != "" || !strings.Contains(raw, "://") {
		return urlWithheld
	}
	path := u.Path
	if redisSchemes[u.Scheme] {
		match := redisDatabaseSuffix.FindStringSubmatch(path)
		switch {
		case match != nil && match[1] != "":
			path = "/" + match[1]
		case match != nil || path == "":
			path = ""
		default:
			return urlWithheld
		}
	} else if strings.Contains(path, "@") {
		return urlWithheld
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: path}).String()
}

// the validation errors that redigo returns as plain text, before it opens a connection: they quote the part of the URL it rejected
var redisURLValidation = []string{"invalid database: ", "invalid redis URL scheme: "}

// ErrorWithoutURL returns the error without the part of a URL that its text quotes. net/url puts the whole URL and the rejected part into its error (`parse
// "redis://:password@host:x": invalid port ":x" after host`), and redigo quotes the path or the scheme it rejected (`invalid database: <path>`), so whoever logs
// them repeats a password that was typed in the wrong place. A failure to PARSE a URL, or one of those validation errors, becomes a fixed phrase. An error of a
// request that was made (a *url.Error of a refused connection) keeps its operation and reason and loses its URL. Anything else (also nil) is returned as it is:
// a refused connection or a reply of the server holds no credential.
func ErrorWithoutURL(err error) error {
	if err == nil {
		return nil
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		if urlErr.Op == "parse" {
			return errors.New("cannot parse the URL (details withheld)")
		}
		return fmt.Errorf("%s: %w", urlErr.Op, urlErr.Err)
	}
	for _, validation := range redisURLValidation {
		if strings.Contains(err.Error(), validation) {
			return errors.New("the URL is not valid (details withheld)")
		}
	}
	return err
}
