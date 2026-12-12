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
		{desc: "group has not committed anything: everything in the log is unread", start: 0, end: 100, committed: -1, expected: 100},
		{desc: "invalid committed offset (-1001) counts as nothing committed", start: 10, end: 100, committed: -1001, expected: 90},
		{desc: "retention deleted the start of the log: deleted offsets are not unread", start: 50, end: 100, committed: 20, expected: 50},
		{desc: "empty log", start: 100, end: 100, committed: -1, expected: 0},
		{desc: "committed offset ahead of the end (log was recreated)", start: 0, end: 10, committed: 50, expected: 0},
		{desc: "one offset left: the transaction marker after the last message", start: 0, end: 101, committed: 100, expected: 1},
	}
	for _, tc := range testCases {
		t.Run(tc.desc, func(t *testing.T) {
			assert.Equal(t, tc.expected, unreadOffsets(tc.start, tc.end, tc.committed))
		})
	}
}

func TestHasBacklog(t *testing.T) {
	testCases := []struct {
		desc     string
		unread   []int64
		expected bool
	}{
		{desc: "nothing unread", unread: []int64{0}, expected: false},
		{desc: "no partitions", unread: nil, expected: false},
		{desc: "one trailing transaction marker is not a backlog", unread: []int64{staleBacklogTolerance}, expected: false},
		{desc: "two unread offsets are a backlog", unread: []int64{staleBacklogTolerance + 1}, expected: true},
		{desc: "a large backlog", unread: []int64{187000}, expected: true},
		{desc: "any partition with a backlog is enough", unread: []int64{0, 0, 5000, 1}, expected: true},
		{desc: "only markers on every partition", unread: []int64{1, 1, 1}, expected: false},
	}
	for _, tc := range testCases {
		t.Run(tc.desc, func(t *testing.T) {
			assert.Equal(t, tc.expected, hasBacklog(tc.unread))
		})
	}
}
