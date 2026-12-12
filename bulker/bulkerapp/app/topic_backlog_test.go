package app

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestUnreadOffsets(t *testing.T) {
	testCases := []struct {
		desc      string
		start     int64
		end       int64
		committed int64
		expected  int64
	}{
		{desc: "fully read topic", start: 0, end: 100, committed: 100, expected: 0},
		{desc: "part of the topic is unread", start: 0, end: 100, committed: 40, expected: 60},
		{desc: "no committed offset (never read or expired): nothing to replay", start: 0, end: 100, committed: -1, expected: 0},
		{desc: "invalid committed offset (-1001) counts as no committed offset", start: 10, end: 100, committed: -1001, expected: 0},
		{desc: "retention deleted the start of the log: deleted offsets are not unread", start: 50, end: 100, committed: 20, expected: 50},
		{desc: "empty log", start: 100, end: 100, committed: 100, expected: 0},
		{desc: "committed offset ahead of the end (log was recreated)", start: 0, end: 10, committed: 50, expected: 0},
		{desc: "one offset left: the transaction marker after the last message", start: 0, end: 101, committed: 100, expected: 1},
	}
	for _, tc := range testCases {
		t.Run(tc.desc, func(t *testing.T) {
			assert.Equal(t, tc.expected, unreadOffsets(tc.start, tc.end, tc.committed))
		})
	}
}

func TestTopicBacklog(t *testing.T) {
	testCases := []struct {
		desc          string
		partitions    []partitionOffsets
		expectedHas   bool
		expectedKnown bool
	}{
		{desc: "no partitions", partitions: nil, expectedHas: false, expectedKnown: true},
		{desc: "fully read", partitions: []partitionOffsets{{start: 0, end: 100, committed: 100}}, expectedHas: false, expectedKnown: true},
		{desc: "one trailing transaction marker is not a backlog", partitions: []partitionOffsets{{start: 0, end: 101, committed: 100}}, expectedHas: false, expectedKnown: true},
		{desc: "two unread offsets are a backlog", partitions: []partitionOffsets{{start: 0, end: 102, committed: 100}}, expectedHas: true, expectedKnown: true},
		{desc: "a large backlog", partitions: []partitionOffsets{{start: 0, end: 200000, committed: 13000}}, expectedHas: true, expectedKnown: true},
		{desc: "expired group offsets are not a backlog", partitions: []partitionOffsets{{start: 0, end: 5000, committed: -1}}, expectedHas: false, expectedKnown: true},
		{desc: "any partition with a backlog is enough", partitions: []partitionOffsets{{start: 0, end: 10, committed: 10}, {start: 0, end: 5000, committed: 10}}, expectedHas: true, expectedKnown: true},
		{desc: "a partition Kafka failed to answer for makes the topic unknown", partitions: []partitionOffsets{{start: 0, end: 5000, committed: 10}, {failed: true}}, expectedHas: false, expectedKnown: false},
	}
	for _, tc := range testCases {
		t.Run(tc.desc, func(t *testing.T) {
			has, known := topicBacklog(tc.partitions)
			assert.Equal(t, tc.expectedHas, has)
			assert.Equal(t, tc.expectedKnown, known)
		})
	}
}

func TestBacklogDecision(t *testing.T) {
	now := time.Now()
	fresh := now.Add(-staleBacklogRecheckPeriod / 2)
	expired := now.Add(-2 * staleBacklogRecheckPeriod)
	testCases := []struct {
		desc            string
		entry           backlogCacheEntry
		cached          bool
		hasConsumer     bool
		expectedKeep    bool
		expectedRecheck bool
	}{
		{desc: "no answer, consumer exists: keep it and ask", cached: false, hasConsumer: true, expectedKeep: true, expectedRecheck: true},
		{desc: "no answer, no consumer: stale, ask", cached: false, hasConsumer: false, expectedKeep: false, expectedRecheck: true},
		{desc: "fresh backlog answer", entry: backlogCacheEntry{hasBacklog: true, known: true, checkedAt: fresh}, cached: true, hasConsumer: false, expectedKeep: true, expectedRecheck: false},
		{desc: "fresh no-backlog answer retires a running consumer", entry: backlogCacheEntry{known: true, checkedAt: fresh}, cached: true, hasConsumer: true, expectedKeep: false, expectedRecheck: false},
		{desc: "expired no-backlog answer is not trusted: running consumer stays, ask again", entry: backlogCacheEntry{known: true, checkedAt: expired}, cached: true, hasConsumer: true, expectedKeep: true, expectedRecheck: true},
		{desc: "expired backlog answer is not trusted either", entry: backlogCacheEntry{hasBacklog: true, known: true, checkedAt: expired}, cached: true, hasConsumer: false, expectedKeep: false, expectedRecheck: true},
		{desc: "failed attempt just made: do not ask again yet, running consumer stays", entry: backlogCacheEntry{checkedAt: fresh}, cached: true, hasConsumer: true, expectedKeep: true, expectedRecheck: false},
		{desc: "failed attempt just made, no consumer: stale, do not ask again yet", entry: backlogCacheEntry{checkedAt: fresh}, cached: true, hasConsumer: false, expectedKeep: false, expectedRecheck: false},
		{desc: "failed attempt long ago: ask again", entry: backlogCacheEntry{checkedAt: expired}, cached: true, hasConsumer: true, expectedKeep: true, expectedRecheck: true},
	}
	for _, tc := range testCases {
		t.Run(tc.desc, func(t *testing.T) {
			keep, recheck := backlogDecision(tc.entry, tc.cached, tc.hasConsumer, now)
			assert.Equal(t, tc.expectedKeep, keep, "keep")
			assert.Equal(t, tc.expectedRecheck, recheck, "recheck")
		})
	}
}
