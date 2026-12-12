package app

import (
	"testing"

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
