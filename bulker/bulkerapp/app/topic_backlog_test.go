package app

import (
	"context"
	"sync"
	"sync/atomic"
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

func TestRunLimited(t *testing.T) {
	items := make([]string, 200)
	for i := range items {
		items[i] = "topic"
	}
	t.Run("runs every item and never more than the limit at once", func(t *testing.T) {
		var running, peak, calls int32
		started := runLimited(context.Background(), items, 8, func(string) {
			now := atomic.AddInt32(&running, 1)
			for {
				old := atomic.LoadInt32(&peak)
				if now <= old || atomic.CompareAndSwapInt32(&peak, old, now) {
					break
				}
			}
			time.Sleep(time.Millisecond)
			atomic.AddInt32(&calls, 1)
			atomic.AddInt32(&running, -1)
		})
		assert.Equal(t, int32(200), calls)
		assert.Len(t, started, 200)
		assert.LessOrEqual(t, peak, int32(8))
	})
	t.Run("a canceled context starts nothing", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		var calls int32
		started := runLimited(ctx, items, 8, func(string) { atomic.AddInt32(&calls, 1) })
		assert.Equal(t, int32(0), calls)
		assert.Empty(t, started)
	})
	t.Run("cancellation while the slots are busy stops the remaining items", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		var calls int32
		var once sync.Once
		started := runLimited(ctx, items, 4, func(string) {
			atomic.AddInt32(&calls, 1)
			once.Do(cancel)
			time.Sleep(5 * time.Millisecond)
		})
		// the calls that were already started may finish, the rest of the 200 must not start
		assert.LessOrEqual(t, calls, int32(8))
		// what is reported as started is exactly what was called, so the rest can be told apart as skipped
		assert.Equal(t, int(calls), len(started))
	})
}

func TestIsClosed(t *testing.T) {
	tm := &TopicManager{closed: make(chan struct{})}
	assert.False(t, tm.isClosed())
	close(tm.closed)
	assert.True(t, tm.isClosed())
}

func TestAcceptBacklogResult(t *testing.T) {
	scanStarted := time.Now()
	assert.True(t, acceptBacklogResult(time.Time{}, scanStarted), "the topic was never seen fresh")
	assert.True(t, acceptBacklogResult(scanStarted.Add(-time.Minute), scanStarted), "it was seen fresh before the scan began")
	assert.False(t, acceptBacklogResult(scanStarted.Add(time.Second), scanStarted), "it got new messages after the scan began")
}
