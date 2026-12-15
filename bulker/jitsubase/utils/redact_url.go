package utils

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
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
			// redigo runs Atoi on it and rejects what does not fit an int (invalid database: <the path>)
			if _, err := strconv.Atoi(match[1]); err != nil {
				return urlWithheld
			}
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

// networkFailure reports an error that is a failure of the network or of the TLS handshake, decided by what it IS: a refused or timed out connection, a name that
// does not resolve, a certificate that does not verify. None of them quotes anything that was sent.
func networkFailure(err error) bool {
	var netErr net.Error
	var verify *tls.CertificateVerificationError
	var unknownAuthority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	return errors.As(err, &netErr) || errors.As(err, &verify) || errors.As(err, &unknownAuthority) || errors.As(err, &hostname) || errors.As(err, &invalid)
}

// ErrorWithoutURL returns what an error of dialling a URL may say. The default is to say nothing: only a typed network failure (refused, timed out, no such host,
// a certificate that does not verify) passes as it is, and an error of a request that was made keeps its operation and that reason and loses its URL. Anything else
// becomes a fixed phrase, because it can quote what was sent: net/url quotes the URL and the rejected port (`parse "redis://:password@host:x": invalid port ":x"`),
// redigo quotes the path, the scheme or the whole input of a URL it rejects (`invalid database: <path>`, `url is opaque: <input>`), and a Redis without AUTH answers
// `unknown command 'AUTH', with args beginning with: '<password>'`. Which text an error has is not a safe way to tell them apart; what it is, is.
func ErrorWithoutURL(err error) error {
	if err == nil {
		return nil
	}
	// an https:// URL for a port that speaks plain HTTP: Go's reason is a fixed sentence with no URL in it, and the clue is the same, the scheme and the port
	if errors.Is(err, http.ErrSchemeMismatch) {
		return errors.New("server gave HTTP response to HTTPS client: check that the URL scheme (https://) and the port match the server")
	}
	// A record that crypto/tls rejects. When the first record does not look like TLS at all (a rediss:// URL for a port that speaks plain Redis), crypto/tls sets Conn
	// ("the case that a client sent an initial handshake that didn't look like TLS"), and only then: the clue is to check the scheme and the port. Any other record
	// error (an oversized record, a wrong version) comes from a server or a proxy that speaks TLS badly, and the scheme and the port are not what is wrong.
	var recordHeader tls.RecordHeaderError
	if errors.As(err, &recordHeader) {
		if recordHeader.Conn != nil {
			return errors.New("the server did not answer with TLS: check that the URL scheme (rediss://) and the port match the server")
		}
		return errors.New("the server sent an invalid TLS record: check the server, or a proxy in front of it")
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		if urlErr.Op == "parse" {
			return errors.New("cannot parse the URL (details withheld)")
		}
		if networkFailure(urlErr.Err) {
			return fmt.Errorf("%s: %w", urlErr.Op, urlErr.Err)
		}
		return errors.New("the request failed (details withheld)")
	}
	if networkFailure(err) {
		return err
	}
	return errors.New("the connection failed or the URL is not valid (details withheld)")
}
