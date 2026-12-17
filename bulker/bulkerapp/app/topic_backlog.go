package app

import (
	"context"
	"sync"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/jitsucom/bulker/jitsubase/safego"
	"github.com/jitsucom/bulker/jitsubase/types"
)

const (
	// staleBacklogTolerance is the number of unread offsets per partition that is NOT treated as a backlog.
	// A transaction marker takes an offset of its own and is never delivered to a consumer, so a topic that
	// has been read to the end can still show one offset between the committed offset and the end of the log.
	staleBacklogTolerance = 1
	// staleBacklogRecheckPeriod is how long the answer for a topic is reused before Kafka is asked again.
	staleBacklogRecheckPeriod = time.Minute
	// staleBacklogRequestTimeout limits one round of admin requests.
	staleBacklogRequestTimeout = 30 * time.Second
	// staleBacklogSlowCheck is the duration of a check that is worth an info message.
	staleBacklogSlowCheck = 2 * time.Second
	// staleBacklogParallelRequests is the number of consumer groups whose committed offsets are fetched in parallel.
	// Kafka admin API returns committed offsets of one consumer group per request.
	staleBacklogParallelRequests = 8
)

// backlogConsumerGroup is the group id of the consumer that the admin client of the check is derived from. The consumer
// never subscribes, so the group has no members and never commits anything.
const backlogConsumerGroup = "bulker-stale-topics-backlog-check"

// newBacklogAdminClient creates the admin client that reads committed offsets of consumer groups. It is derived from a
// consumer that has a group id: librdkafka 2.16.0 handles a coordinator error in an offset lookup by dereferencing the
// consumer group handle, which an admin client without a consumer lacks (fixed upstream after the 2.16.0 release).
// The consumer must be closed after the admin client.
func newBacklogAdminClient(kafkaConfig *kafka.ConfigMap) (*kafka.AdminClient, *kafka.Consumer, error) {
	config := kafka.ConfigMap{}
	for k, v := range *kafkaConfig {
		config[k] = v
	}
	config["group.id"] = backlogConsumerGroup
	config["enable.auto.commit"] = false
	consumer, err := kafka.NewConsumer(&config)
	if err != nil {
		return nil, nil, err
	}
	admin, err := kafka.NewAdminClientFromConsumer(consumer)
	if err != nil {
		_ = consumer.Close()
		return nil, nil, err
	}
	return admin, consumer, nil
}

type backlogCacheEntry struct {
	// hasBacklog is the answer. It means something only if known is true
	hasBacklog bool
	// known is false when Kafka could not answer: the attempt is remembered so that it is not repeated at once
	known     bool
	checkedAt time.Time
}

// acceptBacklogResult tells whether the result of a scan that began at started still describes the topic. freshSeen is
// when a metadata refresh last saw the topic not stale (the zero time if it has not): a scan that began before that used
// a log end from before the new messages, and its answer would bring back "no backlog" for an idle period that is over.
func acceptBacklogResult(freshSeen time.Time, started time.Time) bool {
	return !freshSeen.After(started)
}

// backlogDecision tells whether a stale-looking topic keeps its consumer and whether Kafka must be asked again.
// An answer is trusted only for staleBacklogRecheckPeriod. Without a trusted answer (none yet, expired or Kafka could
// not give one) a topic that has a consumer keeps it, because a drain that is in progress must not be interrupted by
// a missing answer, and a topic without a consumer is treated as stale, as it was before the check existed.
func backlogDecision(entry backlogCacheEntry, cached bool, hasConsumer bool, now time.Time) (keep bool, recheck bool) {
	if cached && now.Sub(entry.checkedAt) < staleBacklogRecheckPeriod {
		if entry.known {
			return entry.hasBacklog, false
		}
		return hasConsumer, false
	}
	return hasConsumer, true
}

// partitionOffsets are the offsets that tell how much of a partition its consumer group has not read yet.
type partitionOffsets struct {
	// start and end are the first offset of the log and the offset after the last one.
	start, end int64
	// committed is the offset committed by the consumer group. A negative value means that the group has no committed offset.
	committed int64
	// failed is true when Kafka did not give the log offsets or the committed offset of the partition.
	failed bool
}

// unreadOffsets returns the number of offsets of a partition that the consumer group has not read yet.
// A group without a committed offset has nothing that could be called unread: it either never read the topic or its
// offsets expired (Kafka deletes the offsets of a group that has been idle for offsets.retention.minutes), and in both
// cases the retained log is not a backlog to be replayed.
func unreadOffsets(start, end, committed int64) int64 {
	if committed < 0 {
		return 0
	}
	position := max(committed, start)
	if end <= position {
		return 0
	}
	return end - position
}

// topicBacklog tells whether a topic has a backlog: more than staleBacklogTolerance unread offsets in any partition.
// known is false when Kafka could not answer for some partition: the caller must not guess.
func topicBacklog(partitions []partitionOffsets) (has bool, known bool) {
	for _, p := range partitions {
		if p.failed {
			return false, false
		}
		if unreadOffsets(p.start, p.end, p.committed) > staleBacklogTolerance {
			has = true
		}
	}
	return has, true
}

// topicsWithBacklog returns the topics that look stale (their newest message is older than the cut-off) but still hold
// messages that their consumer group has not read yet. Such topics must keep their consumer: reading the backlog is
// exactly what it is for, and dropping it leaves the messages unread until retention deletes them.
//
// It never waits for Kafka. It answers from what is known (see backlogDecision) and starts a background check for
// topics that have no trusted answer; when the check has answers, a metadata refresh is requested so that they are
// applied at once. A topic that is not stale anymore loses its answer.
//
// Only topics whose consumer runs on this shard are checked, so the number of Kafka requests stays small however many
// idle topics the cluster has.
func (tm *TopicManager) topicsWithBacklog(metadata *kafka.Metadata, lastMessageDates map[string]*time.Time, staleCutOff time.Time) types.Set[string] {
	result := types.NewSet[string]()
	if tm.backlogAdminClient == nil {
		return result
	}
	now := time.Now()
	partitions := make(map[string][]int32)
	var toCheck []string

	tm.Lock()
	for topic, topicMetadata := range metadata.Topics {
		if tm.abandonedTopics.Contains(topic) {
			continue
		}
		last, ok := lastMessageDates[topic]
		if !ok {
			last, ok = tm.topicLastActiveDate[topic]
		}
		if ok && last != nil && !last.Before(staleCutOff) {
			// the topic is not stale: an answer given while it was idle must not outlive the idle period, and the
			// result of a scan that is running now must not be stored either
			delete(tm.backlogCache, topic)
			tm.backlogFreshSeen[topic] = now
			continue
		}
		destinationId, mode, tableName, err := ParseTopicId(topic)
		if err != nil || mode == profilesTopicMode || mode == deadTopicMode {
			continue
		}
		if tm.repository.GetDestination(destinationId) == nil {
			continue
		}
		if startConsumer, _ := tm.startConsumerOnThisShard(topic, mode, destinationId, tableName, len(topicMetadata.Partitions)); !startConsumer {
			continue
		}
		entry, cached := tm.backlogCache[topic]
		dstTopics, ok := tm.destinationTopics[destinationId]
		keep, recheck := backlogDecision(entry, cached, ok && dstTopics.Contains(topic), now)
		if keep {
			result.Put(topic)
		}
		if recheck {
			ids := make([]int32, 0, len(topicMetadata.Partitions))
			for _, partition := range topicMetadata.Partitions {
				ids = append(ids, partition.ID)
			}
			partitions[topic] = ids
			toCheck = append(toCheck, topic)
		}
	}
	// forget topics that do not exist anymore
	for topic := range tm.backlogCache {
		if _, exists := metadata.Topics[topic]; !exists {
			delete(tm.backlogCache, topic)
		}
	}
	for topic := range tm.backlogFreshSeen {
		if _, exists := metadata.Topics[topic]; !exists {
			delete(tm.backlogFreshSeen, topic)
		}
	}
	startCheck := len(toCheck) > 0 && !tm.backlogChecking
	if tm.backlogClosing {
		startCheck = false
	}
	if startCheck {
		tm.backlogChecking = true
		// Close waits for the worker before it releases Kafka resources
		tm.backlogWorker.Add(1)
	}
	tm.Unlock()

	if startCheck {
		safego.Run(func() {
			defer tm.backlogWorker.Done()
			tm.refreshBacklogCache(toCheck, partitions)
		})
	}
	return result
}

// refreshBacklogCache asks Kafka about the topics, stores the answers and requests a metadata refresh.
func (tm *TopicManager) refreshBacklogCache(topics []string, partitions map[string][]int32) {
	started := time.Now()
	answers, skipped, err := tm.checkBacklog(topics, partitions)
	if err != nil {
		tm.Errorf("Failed to check unread messages of stale topics: %v", err)
	}
	if elapsed := time.Since(started); elapsed > staleBacklogSlowCheck {
		tm.Infof("Checking unread messages of %d stale topics took %v", len(topics), elapsed)
	} else {
		tm.Debugf("Checked unread messages of %d stale topics in %v", len(topics), elapsed)
	}
	answered := false
	tm.Lock()
	for _, topic := range topics {
		if !acceptBacklogResult(tm.backlogFreshSeen[topic], started) {
			// the topic got new messages after this scan began: its result describes the idle period that is over
			continue
		}
		has, known := answers[topic]
		if !known {
			if skipped[topic] {
				// the scan ran out of time before it asked about this topic: nothing failed, ask at the next refresh
				continue
			}
			// Kafka could not tell: remember the attempt, so that the topic is asked about again only after
			// staleBacklogRecheckPeriod and not at every refresh
			tm.backlogCache[topic] = backlogCacheEntry{checkedAt: started}
			continue
		}
		answered = true
		previous, cached := tm.backlogCache[topic]
		tm.backlogCache[topic] = backlogCacheEntry{hasBacklog: has, known: true, checkedAt: started}
		if has && (!cached || !previous.known || !previous.hasBacklog) {
			tm.Infof("Topic %s has no new messages for more than %d hours but still has unread messages. Consumer is kept", topic, tm.config.TopicLivenessThresholdHours())
		}
	}
	tm.backlogChecking = false
	tm.Unlock()
	if !answered {
		return
	}
	// apply the answers without waiting for the next periodic refresh. Close does not close refreshChan until this
	// worker is done
	select {
	case tm.refreshChan <- true:
	default:
	}
}

// checkBacklog asks Kafka for the log start, the log end and the committed offsets of the topics' partitions
// (the consumer group of a topic has the topic's name) and tells for every topic whether it has a backlog.
// A topic is missing from the result if Kafka could not answer for it. skipped are the topics that were not asked about
// at all because the scan ran out of time: they are not failures, and stay eligible for the next scan.
func (tm *TopicManager) checkBacklog(topics []string, partitions map[string][]int32) (answers map[string]bool, skipped map[string]bool, err error) {
	// tm.ctx is canceled by Close: the shutdown is not held back for the whole request timeout
	ctx, cancel := context.WithTimeout(tm.ctx, staleBacklogRequestTimeout)
	defer cancel()

	names := make([]string, len(topics))
	copy(names, topics)
	latestRequest := make(map[kafka.TopicPartition]kafka.OffsetSpec)
	earliestRequest := make(map[kafka.TopicPartition]kafka.OffsetSpec)
	for i := range names {
		for _, partition := range partitions[names[i]] {
			tp := kafka.TopicPartition{Topic: &names[i], Partition: partition}
			latestRequest[tp] = kafka.LatestOffsetSpec
			earliestRequest[tp] = kafka.EarliestOffsetSpec
		}
	}
	end, err := tm.listLogOffsets(ctx, latestRequest)
	if err != nil {
		return nil, nil, err
	}
	start, err := tm.listLogOffsets(ctx, earliestRequest)
	if err != nil {
		return nil, nil, err
	}

	answers = make(map[string]bool, len(names))
	skipped = make(map[string]bool)

	// A log with no more than staleBacklogTolerance offsets cannot hold a backlog: no need to ask for committed offsets
	var needCommitted []string
	for _, topic := range names {
		small := true
		known := true
		for _, partition := range partitions[topic] {
			key := topicPartitionKey{topic, partition}
			e, okEnd := end[key]
			s, okStart := start[key]
			if !okEnd || !okStart {
				known = false
				break
			}
			if e-s > staleBacklogTolerance {
				small = false
			}
		}
		if !known {
			continue
		}
		if small {
			answers[topic] = false
		} else {
			needCommitted = append(needCommitted, topic)
		}
	}

	// committed offsets by topic and partition. A partition that Kafka failed to answer for is absent
	committed := make(map[string]map[int32]int64, len(needCommitted))
	var mu sync.Mutex
	var firstErr error
	asked := runLimited(ctx, needCommitted, staleBacklogParallelRequests, func(topic string) {
		tps := make([]kafka.TopicPartition, 0, len(partitions[topic]))
		for _, partition := range partitions[topic] {
			tps = append(tps, kafka.TopicPartition{Topic: &topic, Partition: partition})
		}
		res, err := tm.backlogAdminClient.ListConsumerGroupOffsets(ctx, []kafka.ConsumerGroupTopicPartitions{{Group: topic, Partitions: tps}})
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			return
		}
		for _, group := range res.ConsumerGroupsTopicPartitions {
			byPartition := make(map[int32]int64, len(group.Partitions))
			for _, tp := range group.Partitions {
				if tp.Error != nil {
					// the request succeeded but not for this partition: its committed offset is unknown
					continue
				}
				byPartition[tp.Partition] = int64(tp.Offset)
			}
			committed[group.Group] = byPartition
		}
	})
	if firstErr == nil {
		// groups that were not asked about because the scan was cancelled stay unknown
		firstErr = ctx.Err()
	}
	if len(asked) < len(needCommitted) {
		askedSet := make(map[string]bool, len(asked))
		for _, topic := range asked {
			askedSet[topic] = true
		}
		for _, topic := range needCommitted {
			if !askedSet[topic] {
				skipped[topic] = true
			}
		}
	}

	for _, topic := range needCommitted {
		offsets := make([]partitionOffsets, 0, len(partitions[topic]))
		for _, partition := range partitions[topic] {
			key := topicPartitionKey{topic, partition}
			p := partitionOffsets{start: start[key], end: end[key]}
			c, ok := committed[topic][partition]
			if !ok {
				// no answer for the group or for this partition: do not guess
				p.failed = true
			} else {
				p.committed = c
			}
			offsets = append(offsets, p)
		}
		if has, known := topicBacklog(offsets); known {
			answers[topic] = has
		}
	}
	return answers, skipped, firstErr
}

// runLimited calls fn for the items, at most limit calls at a time, and returns when all calls are done. When ctx is
// canceled it stops scheduling: items that were not started are skipped, so that a scan that timed out or was
// canceled by shutdown does not go on submitting requests. It returns the items fn was called for.
func runLimited(ctx context.Context, items []string, limit int, fn func(item string)) []string {
	var wg sync.WaitGroup
	var mu sync.Mutex
	var started []string
	slots := make(chan struct{}, limit)
loop:
	for _, item := range items {
		if ctx.Err() != nil {
			break
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			break loop
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			if ctx.Err() != nil {
				return
			}
			mu.Lock()
			started = append(started, item)
			mu.Unlock()
			fn(item)
		}()
	}
	wg.Wait()
	return started
}

type topicPartitionKey struct {
	topic     string
	partition int32
}

// listLogOffsets returns the requested log offsets of partitions. Partitions that Kafka failed to answer for are omitted.
func (tm *TopicManager) listLogOffsets(ctx context.Context, request map[kafka.TopicPartition]kafka.OffsetSpec) (map[topicPartitionKey]int64, error) {
	res, err := tm.kaftaAdminClient.ListOffsets(ctx, request)
	if err != nil {
		return nil, err
	}
	offsets := make(map[topicPartitionKey]int64, len(res.ResultInfos))
	for tp, info := range res.ResultInfos {
		if tp.Topic == nil || info.Error.Code() != kafka.ErrNoError {
			continue
		}
		offsets[topicPartitionKey{*tp.Topic, tp.Partition}] = int64(info.Offset)
	}
	return offsets, nil
}
