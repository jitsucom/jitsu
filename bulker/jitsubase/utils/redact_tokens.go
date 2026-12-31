package utils

import "regexp"

// tokenPatterns match credentials with a recognisable shape. Connector output (errors, log lines) is shown to
// whoever ran the task, so anything matching is replaced before it is stored or logged. Each pattern needs a fixed
// prefix, which keeps false positives on ordinary text low.
var tokenPatterns = []struct {
	kind string
	re   *regexp.Regexp
}{
	// PEM private key: the header, the base64 body (also JSON-escaped, "\n" as two characters, as in service-account
	// keys) and the END line if present (the text may already have been cut). No lazy ".*?END" search: on text with
	// many headers and no END that rescans to the end for each header, which is quadratic.
	{"private-key", regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\]*(?:-----END [A-Z ]*PRIVATE KEY-----)?`)},
	// JWT: header and payload are base64url JSON, so both start with "eyJ".
	{"jwt", regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*`)},
	// Google OAuth access token. Service-account tokens carry more dots
	// ("ya29.c.c0…"), so dots are part of the token.
	{"google-token", regexp.MustCompile(`ya29\.[A-Za-z0-9._-]+`)},
	{"google-api-key", regexp.MustCompile(`AIza[0-9A-Za-z_-]{35}`)},
	// No leading \b on the prefixed patterns below: in JSON-escaped text a token often follows "\n" or "\t", whose
	// letter is a word character, so \b would not fire there. The prefixes are specific enough on their own.
	{"aws-key", regexp.MustCompile(`(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{"github-token", regexp.MustCompile(`(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})`)},
	{"slack-token", regexp.MustCompile(`xox[abposr]-[A-Za-z0-9-]{10,}`)},
	{"stripe-key", regexp.MustCompile(`[sr]k_live_[0-9A-Za-z]{16,}`)},
}

// RedactTokens replaces every substring that looks like a known credential type with "[REDACTED <kind>]".
// It is best effort: a secret without a recognisable shape (a password, say) passes through unchanged.
// Apply it before truncating, so a token cut in half by the length limit cannot slip past the patterns.
func RedactTokens(s string) string {
	for _, p := range tokenPatterns {
		// ReplaceAll copies the whole input even when nothing matches; connector lines can be ~100 MB.
		if !p.re.MatchString(s) {
			continue
		}
		s = p.re.ReplaceAllLiteralString(s, "[REDACTED "+p.kind+"]")
	}
	return s
}
