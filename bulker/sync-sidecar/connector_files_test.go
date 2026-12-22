package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/jitsucom/bulker/eventslog"
)

// secretMarker stands for a credential only the sidecar can read: its Kubernetes token or the destination config.
const secretMarker = "SECRET-ONLY-THE-SIDECAR-MAY-READ"

// captureTaskLog records every task-log line the sidecar sends (the ClickHouse path of sendLog).
type captureTaskLog struct {
	eventslog.DummyEventsLogService
	mu    sync.Mutex
	lines []string
}

func (c *captureTaskLog) Id() string { return "clickhouse-capture" }
func (c *captureTaskLog) InsertTaskLog(level, logger, message, _, _ string, _ time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lines = append(c.lines, level+" "+logger+" "+message)
	return nil
}
func (c *captureTaskLog) all() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.lines, "\n")
}

func newCapturingReadSideCar() (*ReadSideCar, *captureTaskLog) {
	capture := &captureTaskLog{}
	return &ReadSideCar{AbstractSideCar: &AbstractSideCar{logLevel: "INFO", dbLogLevel: "INFO", eventsLogService: capture}}, capture
}

// writeSecret creates a file standing in for the destination config or the token, outside the connector's directory.
func writeSecret(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "destinationConfig.json")
	if err := os.WriteFile(p, []byte(`{"password":"`+secretMarker+`"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func mkfifo(t *testing.T, p string) {
	t.Helper()
	if err := syscall.Mkfifo(p, 0o666); err != nil {
		t.Fatal(err)
	}
}

// withTimeout fails the test instead of hanging when a read blocks on a FIFO.
func withTimeout(t *testing.T, what string, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); f() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s blocked: a FIFO in the connector's directory must not hang the sidecar", what)
	}
}

func TestOpenConnectorFileAcceptsOnlyTheExpectedKind(t *testing.T) {
	dir := t.TempDir()
	secret := writeSecret(t)
	regular := filepath.Join(dir, "regular")
	if err := os.WriteFile(regular, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(dir, "fifo")
	mkfifo(t, fifo)

	if b, err := readConnectorFile(regular); err != nil || string(b) != "ok" {
		t.Fatalf("regular file: %q, %v", b, err)
	}
	for _, p := range []string{link, fifo, dir} {
		var err error
		withTimeout(t, "reading "+p, func() { _, err = readConnectorFile(p) })
		if err == nil {
			t.Errorf("%s: read as a regular file", p)
		} else if strings.Contains(err.Error(), secretMarker) {
			t.Errorf("%s: error carries the content: %v", p, err)
		}
	}

	// A FIFO is accepted where a pipe is expected; its writer arrives later, as the source's does.
	go func() {
		w, err := os.OpenFile(fifo, os.O_WRONLY, 0)
		if err == nil {
			_, _ = w.WriteString("line\n")
			_ = w.Close()
		}
	}()
	var pipe *os.File
	var err error
	withTimeout(t, "opening the FIFO", func() { pipe, err = openConnectorFile(fifo, connectorFIFO) })
	if err != nil {
		t.Fatalf("FIFO: %v", err)
	}
	_ = pipe.Close()
	for _, p := range []string{link, regular} {
		if f, err := openConnectorFile(p, connectorFIFO); err == nil {
			_ = f.Close()
			t.Errorf("%s: opened as the connector pipe", p)
		}
	}
}

// discover runs the connector, so every file in /shared may be its choice: a symlink to a credential must not reach
// the task log, a FIFO must not hang the relay, and an ordinary artifact is still relayed.
func TestRelayDoesNotFollowConnectorFiles(t *testing.T) {
	dir := t.TempDir()
	secret := writeSecret(t)
	for _, name := range []string{"discover.stderr", "discover.jsonl", "init-stolen.log"} {
		if err := os.Symlink(secret, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	mkfifo(t, filepath.Join(dir, "init-hang.log"))
	if err := os.WriteFile(filepath.Join(dir, "init-ok.log"), []byte("an ordinary init line\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	s, capture := newCapturingReadSideCar()
	withTimeout(t, "relaying init logs", func() { s.relayInitContainerLogsIn(dir) })
	logged := capture.all()
	if strings.Contains(logged, secretMarker) {
		t.Fatalf("a credential reached the task log through a connector symlink:\n%s", logged)
	}
	if !strings.Contains(logged, "an ordinary init line") {
		t.Errorf("the regular init artifact was not relayed:\n%s", logged)
	}
	for _, name := range []string{"discover.stderr", "discover.jsonl", "init-stolen.log", "init-hang.log"} {
		if !strings.Contains(logged, "WARN jitsu not relaying refusing "+filepath.Join(dir, name)) {
			t.Errorf("refusing %s was not reported as a warning:\n%s", name, logged)
		}
	}
	// Skipping a log must not change the outcome of the sync.
	if s.firstErr != nil {
		t.Errorf("a refused init artifact marked the task as failed: %v", s.firstErr)
	}
}

func TestReadSideCarLoadsRefuseConnectorSymlinks(t *testing.T) {
	dir := t.TempDir()
	secret := writeSecret(t)
	for _, name := range []string{"catalog.json", "state.json", "destinationConfig.json"} {
		if err := os.Symlink(secret, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("CONFIGS_PATH", dir)
	s := &ReadSideCar{}

	if err := s.loadCatalog(); err == nil || strings.Contains(err.Error(), secretMarker) {
		t.Errorf("catalog.json symlink: err = %v", err)
	}
	if st, ok := s.loadState(); ok || strings.Contains(st, secretMarker) {
		t.Errorf("state.json symlink was loaded as state %q", st)
	}
	// An older template reads the destination config from /shared, where the connector could plant a link.
	t.Setenv("DESTINATION_CONFIG_PATH", "")
	if err := s.loadDestinationConfig(); err == nil || s.destinationConfig != nil {
		t.Errorf("destinationConfig.json symlink in /shared: err = %v, loaded %v", err, s.destinationConfig)
	}
}

func TestExtractCatalogFromDiscoverRefusesConnectorFiles(t *testing.T) {
	dir := t.TempDir()
	secret := writeSecret(t)
	link := filepath.Join(dir, "discover.jsonl")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	if c, err := extractCatalogFromDiscover(link); err == nil {
		t.Errorf("symlinked discover output was read, catalog %v", c)
	}
	fifo := filepath.Join(dir, "fifo.jsonl")
	mkfifo(t, fifo)
	var err error
	withTimeout(t, "load-catalog-state reading a FIFO", func() { _, err = extractCatalogFromDiscover(fifo) })
	if err == nil {
		t.Error("a FIFO was read as discover output")
	}
}

// The source mounts /pipes read-write; a pipe it replaced with a link or a file must not be read.
func TestOpenPipeRefusesAReplacedPipe(t *testing.T) {
	dir := t.TempDir()
	secret := writeSecret(t)
	link := filepath.Join(dir, "stderr")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	s, capture := newCapturingReadSideCar()
	if f := s.AbstractSideCar.openPipe(link); f != nil {
		_ = f.Close()
		t.Fatal("a symlink was opened as the connector pipe")
	}
	if s.firstErr == nil || !strings.Contains(capture.all(), link) {
		t.Errorf("the refused pipe was not reported: firstErr=%v log=%q", s.firstErr, capture.all())
	}
}

// At shutdown the sidecar closes the pipes to stop reading. A connector can hold its pipe open without writing, so
// Close must wake a blocked read, as it did with os.Open. Linux only: FIFOs are pollable there, and production runs
// there; on macOS a blocked FIFO read is not woken by Close even with os.Open.
func TestConnectorPipeReadIsInterruptedByClose(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("FIFO reads are only interruptible by Close on Linux")
	}
	p := filepath.Join(t.TempDir(), "stderr")
	mkfifo(t, p)
	writer := make(chan *os.File, 1)
	go func() {
		w, _ := os.OpenFile(p, os.O_WRONLY, 0)
		writer <- w
	}()
	f, err := openConnectorFile(p, connectorFIFO)
	if err != nil {
		t.Fatal(err)
	}
	w := <-writer
	defer w.Close()
	done := make(chan struct{})
	go func() {
		buf := make([]byte, 16)
		_, _ = f.Read(buf)
		close(done)
	}()
	time.Sleep(200 * time.Millisecond)
	_ = f.Close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("a read from a silent connector pipe was not interrupted by Close: shutdown could hang")
	}
}
