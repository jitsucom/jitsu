package main

import (
	"bytes"
	"os"
	"os/exec"
	"testing"

	"github.com/jitsucom/bulker/sync-sidecar/db"
)

func TestSpecDatabaseConfigExit(t *testing.T) {
	if os.Getenv("TEST_SPEC_CONFIG_EXIT") == "1" {
		sidecar := &SpecCatalogSideCar{AbstractSideCar: &AbstractSideCar{command: "spec", databaseURL: os.Getenv("DATABASE_URL")}}
		sidecar.Run()
		return
	}
	for _, url := range []string{"", "postgres://marker-pass@host:bad-port/db", "postgres://marker-pass@127.0.0.1:1/db"} {
		cmd := exec.Command(os.Args[0], "-test.run=^TestSpecDatabaseConfigExit$")
		cmd.Env = []string{"TEST_SPEC_CONFIG_EXIT=1", "SPEC_POD_NAME=spec-test", "DATABASE_URL=" + url}
		out, err := cmd.CombinedOutput()
		exit, ok := err.(*exec.ExitError)
		if !ok || exit.ExitCode() != db.SpecConfigExitCode || bytes.Contains(out, []byte("marker-pass")) {
			t.Fatalf("expected a sanitized configuration failure: %v %q", err, out)
		}
	}
}

func TestMalformedClickHouseURLLog(t *testing.T) {
	if os.Getenv("TEST_CLICKHOUSE_LOG") == "1" {
		main()
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestMalformedClickHouseURLLog$")
	// An empty spec DB setting ends the child immediately after log initialization.
	cmd.Env = []string{"TEST_CLICKHOUSE_LOG=1", "COMMAND=spec", "SPEC_POD_NAME=spec-test",
		"CLICKHOUSE_URL=https://user:marker-pass@host:invalid/db"}
	out, err := cmd.CombinedOutput()
	exit, ok := err.(*exec.ExitError)
	if !ok || exit.ExitCode() != db.SpecConfigExitCode || !bytes.Contains(out, []byte("Unable to create ClickHouse events log")) || bytes.Contains(out, []byte("marker-pass")) {
		t.Fatalf("expected a sanitized ClickHouse startup error: %v %q", err, out)
	}
}
