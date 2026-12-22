package main

import (
	"bytes"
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
	cmd.Env = []string{"TEST_CREDENTIAL_DIAGNOSTICS=1", "COMMAND=spec", "REQUIRE_DATABASE_URL=true",
		"DATABASE_URL=", "CLICKHOUSE_URL=https://user:marker-pass@host:invalid/db"}
	out, err := cmd.CombinedOutput()
	exit, ok := err.(*exec.ExitError)
	if !ok || exit.ExitCode() != 2 || !bytes.Contains(out, []byte("DATABASE_URL must be nonempty")) ||
		!bytes.Contains(out, []byte("Unable to create ClickHouse events log")) || bytes.Contains(out, []byte("marker-pass")) {
		t.Fatalf("expected safe credential diagnostics: %v %q", err, out)
	}
}
