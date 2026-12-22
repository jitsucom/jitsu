package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The sidecar must read the destination config from DESTINATION_CONFIG_PATH, a volume the source never mounts, and
// not from CONFIGS_PATH, which is the /shared directory the source container also mounts.
func TestLoadDestinationConfigReadsThePrivateSnapshot(t *testing.T) {
	shared := t.TempDir()
	private := filepath.Join(t.TempDir(), "destinationConfig.json")
	if err := os.WriteFile(private, []byte(`{"destinationType":"postgres","id":"dst-1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CONFIGS_PATH", shared)
	t.Setenv("DESTINATION_CONFIG_PATH", private)

	s := &ReadSideCar{}
	if err := s.loadDestinationConfig(); err != nil {
		t.Fatalf("loadDestinationConfig: %v", err)
	}
	if got := s.destinationConfig["id"]; got != "dst-1" {
		t.Fatalf("destination config id = %v, want dst-1", got)
	}
}

func TestLoadDestinationConfigIgnoresACopyInTheSharedDirectory(t *testing.T) {
	shared := t.TempDir()
	if err := os.WriteFile(filepath.Join(shared, "destinationConfig.json"), []byte(`{"destinationType":"postgres","id":"from-shared"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CONFIGS_PATH", shared)
	t.Setenv("DESTINATION_CONFIG_PATH", filepath.Join(t.TempDir(), "missing.json"))

	s := &ReadSideCar{}
	if err := s.loadDestinationConfig(); err == nil {
		t.Fatalf("loaded %v from the shared directory; it must read only DESTINATION_CONFIG_PATH when that is set", s.destinationConfig)
	}
}

// A Pod from an older template has no DESTINATION_CONFIG_PATH. oauth-refresh then writes to /shared and the sidecar
// must read it there, so a newer sidecar image keeps working until the template is regenerated.
func TestOAuthRefreshAndSidecarAgreeWithoutDestinationConfigPath(t *testing.T) {
	t.Setenv("DESTINATION_CONFIG_PATH", "")
	t.Setenv("CONFIGS_PATH", configOutDir)
	if got, want := destinationConfigOutPath(), configOutDir+"/destinationConfig.json"; got != want {
		t.Fatalf("oauth-refresh writes %s, want %s", got, want)
	}
	if got, want := destinationConfigPath(), destinationConfigOutPath(); got != want {
		t.Fatalf("sidecar reads %s but oauth-refresh writes %s", got, want)
	}
}

func TestOAuthRefreshAndSidecarAgreeWithDestinationConfigPath(t *testing.T) {
	private := filepath.Join(t.TempDir(), "destinationConfig.json")
	t.Setenv("DESTINATION_CONFIG_PATH", private)
	t.Setenv("CONFIGS_PATH", configOutDir)
	if got := destinationConfigOutPath(); got != private {
		t.Fatalf("oauth-refresh writes %s, want %s", got, private)
	}
	if got := destinationConfigPath(); got != private {
		t.Fatalf("sidecar reads %s, want %s", got, private)
	}
}

// The snapshot is a copy taken once: a later change to the Secret-mounted input must not reach the sidecar.
func TestCopyDestinationConfigIsASnapshot(t *testing.T) {
	in := filepath.Join(t.TempDir(), "destinationConfig.json")
	out := filepath.Join(t.TempDir(), "destinationConfig.json")
	if err := os.WriteFile(in, []byte(`{"id":"before"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := copyDestinationConfig(in, out); err != nil {
		t.Fatalf("copyDestinationConfig: %v", err)
	}
	if err := os.WriteFile(in, []byte(`{"id":"after"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"id":"before"}` {
		t.Fatalf("snapshot = %s, want the config as it was when copied", got)
	}
}

func TestCopyDestinationConfigWithoutInputIsNotAnError(t *testing.T) {
	out := filepath.Join(t.TempDir(), "destinationConfig.json")
	if err := copyDestinationConfig(filepath.Join(t.TempDir(), "missing.json"), out); err != nil {
		t.Fatalf("a Pod without a destination (spec, check, discover) must not fail: %v", err)
	}
	if _, err := os.Stat(out); !os.IsNotExist(err) {
		t.Fatalf("no input must write no snapshot, stat err = %v", err)
	}
}
