package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
)

func TestSecretCredentialDiagnostics(t *testing.T) {
	if os.Getenv("TEST_CREDENTIAL_DIAGNOSTICS") == "1" {
		main()
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestSecretCredentialDiagnostics$")
	cmd.Env = []string{"TEST_CREDENTIAL_DIAGNOSTICS=1", "COMMAND=spec", "SYNC_RUNTIME_SECRET_ENABLED=true",
		"DATABASE_URL=", "CLICKHOUSE_URL=https://user:marker-pass@host:invalid/db"}
	out, err := cmd.CombinedOutput()
	exit, ok := err.(*exec.ExitError)
	if !ok || exit.ExitCode() != 2 || !bytes.Contains(out, []byte("DATABASE_URL must be nonempty")) ||
		!bytes.Contains(out, []byte("Unable to create ClickHouse events log")) || bytes.Contains(out, []byte("marker-pass")) {
		t.Fatalf("expected safe credential diagnostics: %v %q", err, out)
	}
}

func TestLeaseRenewalAfterDelayedStartup(t *testing.T) {
	for _, tc := range []struct {
		holder string
		status int
		held   bool
	}{
		{"other-pod", http.StatusOK, false},
		{"this-pod", http.StatusNotFound, false},
		{"this-pod", http.StatusConflict, false},
		{"this-pod", http.StatusOK, true},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				_, _ = w.Write([]byte(`{"spec":{"holderIdentity":"` + tc.holder + `"}}`))
				return
			}
			if r.Method != http.MethodPut || tc.holder != "this-pod" {
				t.Error("unexpected lease modification")
			}
			w.WriteHeader(tc.status)
		}))
		client := leaseClient{http: server.Client(), apiServer: server.URL, namespace: "test", lastToken: "test"}
		held, err := client.Renew("lease", "this-pod")
		server.Close()
		if err != nil || held != tc.held {
			t.Fatalf("holder=%s status=%d held=%v err=%v", tc.holder, tc.status, held, err)
		}
	}
}

func TestQuotaTokenRotation(t *testing.T) {
	if os.Getenv("TEST_QUOTA_TOKEN") == "1" {
		runQuotaCheck()
		return
	}
	for _, tc := range []struct {
		mode, token  string
		status, exit int
	}{
		{"true", "", 200, 2},
		{"true", "rotated\n", 200, 2},
		{"true", "internal\ttab", 200, 0},
		{"true", "rotated", 401, 2},
		{"true", "valid", 503, 0},
		{"false", "inline", 401, 0},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		cmd := exec.Command(os.Args[0], "-test.run=^TestQuotaTokenRotation$")
		cmd.Env = []string{"TEST_QUOTA_TOKEN=1", "SYNC_RUNTIME_SECRET_ENABLED=" + tc.mode, "CONSOLE_URL=" + server.URL,
			"CONSOLE_TOKEN=" + tc.token, "WORKSPACE_ID=ws", "SYNC_ID=sync", "PACKAGE=test", "PACKAGE_VERSION=1"}
		out, err := cmd.CombinedOutput()
		server.Close()
		if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != tc.exit {
			t.Fatalf("mode=%s status=%d expected exit %d, got %v %q", tc.mode, tc.status, tc.exit, err, out)
		}
	}
}
