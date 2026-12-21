package main

import (
	"strings"
	"testing"
	"time"

	"github.com/jitsucom/bulker/eventslog"
	"github.com/jitsucom/bulker/sync-sidecar/db"
)

// captureClickhouseLog stands in for the ClickHouse events log: sendLog routes task logs to any service whose
// Id contains "clickhouse", bypassing db.InsertTaskLog.
type captureClickhouseLog struct {
	eventslog.DummyEventsLogService
	messages []string
}

func (c *captureClickhouseLog) Id() string { return "clickhouse-test" }

func (c *captureClickhouseLog) InsertTaskLog(_, _, message, _, _ string, _ time.Time) error {
	c.messages = append(c.messages, message)
	return nil
}

func TestLogLinesAreBoundedOnTheClickhousePath(t *testing.T) {
	sink := &captureClickhouseLog{}
	s := &AbstractSideCar{eventsLogService: sink, logLevel: "FATAL", dbLogLevel: "INFO"}
	const marker = "MARKER-PAST-THE-CAP"
	s.sourceLog("ERROR", strings.Repeat("upstream body ", 400_000)+marker)
	s.log("short line")
	if len(sink.messages) != 2 {
		t.Fatalf("got %d log lines, want 2", len(sink.messages))
	}
	if m := sink.messages[0]; strings.Contains(m, marker) || len(m) > db.MaxLogLineBytes+64 {
		t.Fatalf("long line stored with %d bytes, marker kept=%v", len(m), strings.Contains(m, marker))
	}
	if sink.messages[1] != "short line" {
		t.Fatalf("short line changed: %q", sink.messages[1])
	}
}
