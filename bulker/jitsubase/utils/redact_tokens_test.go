package utils

import (
	"strings"
	"testing"
	"time"
)

// Synthetic credentials, assembled at run time so the source holds no token-shaped literal.
func fakeTokens() map[string]string {
	r := strings.Repeat
	return map[string]string{
		"jwt":            "eyJ" + "hbGciOiJSUzI1NiJ9" + ".eyJ" + "zdWIiOiJzeXN0ZW0ifQ" + "." + r("s", 20) + "-_" + r("s", 21),
		"google-token":   "ya" + "29.c.c0ASRK0G" + r("A", 40) + "." + r("b", 20) + "-_x",
		"google-api-key": "AI" + "za" + r("B", 35),
		"aws-key":        "AK" + "IA" + r("C", 16),
		"aws-key-sts":    "AS" + "IA" + r("D", 16),
		"github-token":   "gh" + "p_" + r("d", 36),
		"slack-token":    "xo" + "xb-" + r("1", 12) + "-" + r("e", 24),
		"stripe-key":     "sk" + "_live_" + r("f", 24),
		"private-key":    "-----BEGIN " + "PRIVATE KEY-----\n" + r("MIIE", 20) + "\n-----END " + "PRIVATE KEY-----",
	}
}

func TestRedactTokensEveryKind(t *testing.T) {
	for kind, tok := range fakeTokens() {
		in := `check failed: {"error":"` + tok + `"} after 3 tries`
		got := RedactTokens(in)
		// Exact: the whole token is replaced (no tail of it left) and the text around it is untouched.
		if want := `check failed: {"error":"[REDACTED ` + strings.TrimSuffix(kind, "-sts") + `]"} after 3 tries`; got != want {
			t.Fatalf("%s: got %q, want %q", kind, got, want)
		}
		if again := RedactTokens(got); again != got {
			t.Fatalf("%s: redacting twice changed the value: %q", kind, again)
		}
		// Raw JSON lines are logged as-is, so a token often follows an escape such as "\n".
		esc := `{"msg":"creds:\n` + tok + `\nnext"}`
		if got := RedactTokens(esc); strings.Contains(got, tok) || !strings.Contains(got, "[REDACTED ") {
			t.Fatalf("%s after an escape: %q", kind, got)
		}
	}
}

// Text without a token is not copied: connector lines can be ~100 MB, and each pattern used to copy them whole.
func TestRedactTokensDoesNotCopyTextWithoutTokens(t *testing.T) {
	s := strings.Repeat("upstream response body ", 1<<20/23)
	if a := testing.AllocsPerRun(3, func() { RedactTokens(s) }); a > 0 {
		t.Fatalf("%v allocations per call on %d bytes without a token", a, len(s))
	}
}

// Many private-key headers without an END must not make redaction quadratic: this text took about 25 s with a lazy
// ".*?END" pattern and takes milliseconds with a linear one.
func TestRedactTokensStaysLinearOnManyKeyHeaders(t *testing.T) {
	s := strings.Repeat("-----BEGIN "+"PRIVATE KEY-----!", 256*1024/28)
	start := time.Now()
	RedactTokens(s)
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("redacting %d bytes took %v", len(s), d)
	}
}

// Common private key shapes: a service-account key inside JSON (newlines escaped as two characters), and a
// private key whose END line was already cut off.
func TestRedactTokensPrivateKeyForms(t *testing.T) {
	body := strings.Repeat("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", 10)
	for name, in := range map[string]string{
		"json-escaped": `{"type":"service_account","private_key":"-----BEGIN ` + `PRIVATE KEY-----\n` + body + `\n-----END ` + `PRIVATE KEY-----\n","client_email":"x"}`,
		"no-end-line":  "key: -----BEGIN RSA " + "PRIVATE KEY-----\n" + body + "\n" + body[:17],
	} {
		got := RedactTokens(in)
		if strings.Contains(got, body[:24]) || !strings.Contains(got, "[REDACTED private-key]") {
			t.Fatalf("%s: key material kept: %q", name, got)
		}
	}
}

func TestRedactTokensLeavesOrdinaryTextAlone(t *testing.T) {
	for _, in := range []string{
		"invalid credentials",
		"Connection timed out after 30s to warehouse.example.com:5432",
		`{"status":"FAILED","message":"permission denied for table events"}`,
		"eyJ alone is not a token",
		"AKIA123 too short",
		"see https://docs.example.com/akia/ghp/xoxb for help",
		"sk_test_" + strings.Repeat("a", 24), // test-mode keys are not live credentials
	} {
		if got := RedactTokens(in); got != in {
			t.Fatalf("ordinary text changed: %q -> %q", in, got)
		}
	}
}
