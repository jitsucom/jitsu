package app

import (
	"context"
	"sync"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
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

type backlogCacheEntry struct {
	hasBacklog bool
	checkedAt  time.Time
}

// unreadOffsets returns the number of offsets of a partition that the consumer group has not read yet.
// start and end are the first and the next offset of the log, committed is the offset committed by the group.
// A negative committed offset means that the group has not committed anything: reading starts from the log start.
func unreadOffsets(start, end, committed int64) int64 {
	position := committed
	if position < start {
		position = start
	}
	if end <= position {
		return 0
	}
	return end - position
}

// hasBacklog tells whether any partition has more unread offsets than staleBacklogTolerance.
func hasBacklog(unreadByPartition []int64) bool {
	for _, unread := range unreadByPartition {
		if unread > staleBacklogTolerance {
			return true
		}
	}
	return false
}

// topicsWithBacklog returns the topics that look stale (their newest message is older than the cut-off) but still hold
// messages that their consumer group has not read yet. Such topics must keep their consumer: reading the backlog is
// exactly what it is for, and dropping it leaves the messages unread until retention deletes them.
//
// Only topics whose consumer runs on this shard are checked, and an answer is reused for staleBacklogRecheckPeriod,
// so the number of Kafka requests stays small however many idle topics the cluster has.
func (tm *TopicManager) topicsWithBacklog(metadata *kafka.Metadata, lastMessageDates map[string]*time.Time) types.Set[string] {
	result := types.NewSet[string]()
	now := time.Now()
	cutoff := now.Add(-time.Duration(tm.config.KafkaTopicRetentionHours) * time.Hour)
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
		if ok && last != nil && !last.Before(cutoff) {
			// the topic is not stale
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
		if entry, cached := tm.backlogCache[topic]; cached && now.Sub(entry.checkedAt) < staleBacklogRecheckPeriod {
			if entry.hasBacklog {
				result.Put(topic)
			}
			continue
		}
		ids := make([]int32, 0, len(topicMetadata.Partitions))
		for _, partition := range topicMetadata.Partitions {
			ids = append(ids, partition.ID)
		}
		partitions[topic] = ids
		toCheck = append(toCheck, topic)
	}
	// forget topics that do not exist anymore
	for topic := range tm.backlogCache {
		if _, exists := metadata.Topics[topic]; !exists {
			delete(tm.backlogCache, topic)
		}
	}
	tm.Unlock()

	if len(toCheck) == 0 {
		return result
	}
	started := time.Now()
	answers, err := tm.checkBacklog(toCheck, partitions)
	if err != nil {
		tm.Errorf("Failed to check unread messages of stale topics: %v", err)
	}
	if elapsed := time.Since(started); elapsed > staleBacklogSlowCheck {
		tm.Infof("Checking unread messages of %d stale topics took %v", len(toCheck), elapsed)
	} else {
		tm.Debugf("Checked unread messages of %d stale topics in %v", len(toCheck), elapsed)
	}
	tm.Lock()
	defer tm.Unlock()
	for _, topic := range toCheck {
		has, known := answers[topic]
		if !known {
			// Kafka could not tell: keep the previous answer if there is one, otherwise behave as before the check existed
			if entry, cached := tm.backlogCache[topic]; cached && entry.hasBacklog {
				result.Put(topic)
			}
			continue
		}
		previous, cached := tm.backlogCache[topic]
		tm.backlogCache[topic] = backlogCacheEntry{hasBacklog: has, checkedAt: now}
		if has {
			result.Put(topic)
			if !cached || !previous.hasBacklog {
				tm.Infof("Topic %s has no new messages for more than %d hours but still has unread messages. Consumer is kept", topic, tm.config.KafkaTopicRetentionHours)
			}
		}
	}
	return result
}

// checkBacklog asks Kafka for the log start, the log end and the committed offsets of the topics' partitions
// (the consumer group of a topic has the topic's name) and tells for every topic whether it has a backlog.
// A topic is missing from the result if Kafka could not answer for it.
func (tm *TopicManager) checkBacklog(topics []string, partitions map[string][]int32) (map[string]bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), staleBacklogRequestTimeout)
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
		return nil, err
	}
	start, err := tm.listLogOffsets(ctx, earliestRequest)
	if err != nil {
		return nil, err
	}

	answers := make(map[string]bool, len(names))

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

	committed := make(map[string]map[int32]int64, len(needCommitted))
	var mu sync.Mutex
	var firstErr error
	var wg sync.WaitGroup
	limit := make(chan struct{}, staleBacklogParallelRequests)
	for _, topic := range needCommitted {
		topic := topic
		tps := make([]kafka.TopicPartition, 0, len(partitions[topic]))
		for _, partition := range partitions[topic] {
			tps = append(tps, kafka.TopicPartition{Topic: &topic, Partition: partition})
		}
		wg.Add(1)
		limit <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-limit }()
			res, err := tm.kaftaAdminClient.ListConsumerGroupOffsets(ctx, []kafka.ConsumerGroupTopicPartitions{{Group: topic, Partitions: tps}})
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
						continue
					}
					byPartition[tp.Partition] = int64(tp.Offset)
				}
				committed[group.Group] = byPartition
			}
		}()
	}
	wg.Wait()

	for _, topic := range needCommitted {
		unread := make([]int64, 0, len(partitions[topic]))
		known := true
		for _, partition := range partitions[topic] {
			e, okEnd := end[topicPartitionKey{topic, partition}]
			s, okStart := start[topicPartitionKey{topic, partition}]
			groupOffsets, okGroup := committed[topic]
			if !okEnd || !okStart || !okGroup {
				known = false
				break
			}
			c, hasCommitted := groupOffsets[partition]
			if !hasCommitted {
				c = -1
			}
			unread = append(unread, unreadOffsets(s, e, c))
		}
		if known {
			answers[topic] = hasBacklog(unread)
		}
	}
	return answers, firstErr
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
