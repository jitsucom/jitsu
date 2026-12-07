package utils

import "net/url"

const urlWithheld = "(url withheld: it could not be parsed)"

// RedactedURL is what a log may say about a connection URL: where it points (scheme, host, port, path or database number) and nothing that is a way in. The
// user info (redis://:password@host, postgres://user:password@host/db), the query (?password=..., ?token=...) and the fragment are dropped, and a text that does
// not parse as a URL is not repeated at all, because it may be a password or a secret that was typed in the wrong place.
func RedactedURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return urlWithheld
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path}).String()
}
