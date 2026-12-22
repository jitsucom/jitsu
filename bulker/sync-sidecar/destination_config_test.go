package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The sidecar must read the destination config from DESTINATION_CONFIG_PATH, a mount only it has, and not from
// CONFIGS_PATH, which is the /shared directory the source container also mounts.
func TestLoadDestinationConfigReadsTheSidecarOnlyMount(t *testing.T) {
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

func TestLoadDestinationConfigFallsBackToConfigsPath(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "destinationConfig.json"), []byte(`{"destinationType":"postgres","id":"dst-2"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CONFIGS_PATH", dir)
	t.Setenv("DESTINATION_CONFIG_PATH", "")

	s := &ReadSideCar{}
	if err := s.loadDestinationConfig(); err != nil {
		t.Fatalf("loadDestinationConfig: %v", err)
	}
	if got := s.destinationConfig["id"]; got != "dst-2" {
		t.Fatalf("destination config id = %v, want dst-2", got)
	}
}
