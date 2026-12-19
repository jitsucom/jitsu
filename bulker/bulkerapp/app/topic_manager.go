package app

import (
	"context"
	"encoding/base64"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/jitsucom/bulker/bulkerapp/metrics"
	bulker "github.com/jitsucom/bulker/bulkerlib"
	"github.com/jitsucom/bulker/eventslog"
	"github.com/jitsucom/bulker/jitsubase/appbase"
	"github.com/jitsucom/bulker/jitsubase/safego"
	"github.com/jitsucom/bulker/jitsubase/types"
	"github.com/jitsucom/bulker/jitsubase/utils"
)

const (
	retryTopicMode    = "retry"
	deadTopicMode     = "dead"
	profilesTopicMode = "profiles"

	topicLengthLimit = 249
)

var (
	topicPattern = regexp.MustCompile(`^in[.]id[.](.*)[.]m[.](.*)[.](t|b64)[.](.*)$`)

	allTablesToken = "_all_"
)

type TopicManager struct {
	appbase.Service
	sync.Mutex
	ready                     bool
	config                    *Config
	kafkaConfig               *kafka.ConfigMap
	shardNumber               int
	enableConsumers           bool
	requiredDestinationTopics map[string]map[string]string

	kafkaBootstrapServer string
	//consumer         *kafka.Consumer
	kaftaAdminClient *kafka.AdminClient
	// backlogAdminClient is used only to read committed offsets of consumer groups for the stale topics check. It is
	// derived from a consumer (see newBacklogAdminClient). Nil if it could not be created: the check is off then
	backlogAdminClient *kafka.AdminClient
	backlogConsumer    *kafka.Consumer

	repository *Repository
	cron       *Cron
	// destinationTopics by destinationId.
	destinationTopics map[string]types.Set[string]
	// topicLastActiveDate last message timestamp found in topic
	topicLastActiveDate map[string]*time.Time
	abandonedTopics     types.Set[string]
	staleTopics         types.Set[string]
	allTopics           types.Set[string]

	// backlogCache remembers for a while whether a stale-looking topic still has unread messages
	backlogCache map[string]backlogCacheEntry
	// backlogFreshSeen is when a refresh last saw a topic not stale: a scan that began before that must not store its
	// result. Entries of topics that do not exist anymore are removed
	backlogFreshSeen map[string]time.Time
	// backlogChecking is true while a background check of unread messages is running
	backlogChecking bool
	// backlogClosing is set by Close: no background check starts after it
	backlogClosing bool
	// ctx is canceled by Close: Kafka admin requests of the manager use it, so that a request that is in flight does
	// not hold the shutdown back for the whole admin timeout
	ctx       context.Context
	cancelCtx context.CancelFunc
	// refreshLoop tracks the goroutine that refreshes metadata, so that Close can wait for it
	refreshLoop sync.WaitGroup
	// backlogWorker tracks the background check, so that Close can wait for it
	backlogWorker sync.WaitGroup

	topicCache sync.Map // map[string]bool

	//batch consumers by destinationId
	batchConsumers  map[string][]BatchConsumer
	retryConsumers  map[string][]BatchConsumer
	streamConsumers map[string][]StreamConsumer

	batchProducer    *Producer
	streamProducer   *Producer
	eventsLogService eventslog.EventsLogService
	refreshChan      chan bool
	closed           chan struct{}

	startedAt time.Time
	updatedAt time.Time
}

// NewTopicManager returns TopicManager
func NewTopicManager(appContext *Context) (*TopicManager, error) {
	base := appbase.NewServiceBase("topic-manager")
	admin, err := kafka.NewAdminClient(appContext.kafkaConfig)
	if err != nil {
		return nil, base.NewError("Error creating kafka admin client: %v", err)
	}

	allTablesToken = appContext.config.TopicManagerAllTableToken

	var backlogAdmin *kafka.AdminClient
	var backlogConsumer *kafka.Consumer
	if appContext.config.StaleTopics {
		backlogAdmin, backlogConsumer, err = newBacklogAdminClient(appContext.kafkaConfig)
		if err != nil {
			// without it stale topics are retired by the age of their newest message alone, as before the check existed
			base.Errorf("Unread messages of stale topics will not be checked: %v", err)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	return &TopicManager{
		Service:              base,
		config:               appContext.config,
		kafkaConfig:          appContext.kafkaConfig,
		shardNumber:          appContext.shardNumber,
		enableConsumers:      appContext.config.EnableConsumers,
		repository:           appContext.repository,
		cron:                 appContext.cron,
		kaftaAdminClient:     admin,
		backlogAdminClient:   backlogAdmin,
		backlogConsumer:      backlogConsumer,
		kafkaBootstrapServer: appContext.config.KafkaBootstrapServers,
		destinationTopics:    make(map[string]types.Set[string]),
		topicLastActiveDate:  make(map[string]*time.Time),
		backlogCache:         make(map[string]backlogCacheEntry),
		backlogFreshSeen:     make(map[string]time.Time),
		batchProducer:        appContext.batchProducer,
		streamProducer:       appContext.streamProducer,
		eventsLogService:     appContext.eventsLogService,
		batchConsumers:       make(map[string][]BatchConsumer),
		retryConsumers:       make(map[string][]BatchConsumer),
		streamConsumers:      make(map[string][]StreamConsumer),
		abandonedTopics:      types.NewSet[string](),
		allTopics:            types.NewSet[string](),
		closed:               make(chan struct{}),
		ctx:                  ctx,
		cancelCtx:            cancel,
		refreshChan:          make(chan bool, 1),
	}, nil
}

// Start starts TopicManager
func (tm *TopicManager) Start() {
	if tm.config.EnableConsumers {
		tm.Infof("Starting topic manager. Shard Number: %d", tm.shardNumber)
		tm.startedAt = time.Now()
		tm.LoadMetadata()
		// The loop is registered before it is launched, so Close always waits for it. It is released only when the loop
		// returns because the manager is closed, not when it panics and RunWithRestart starts it again.
		tm.refreshLoop.Add(1)
		safego.RunWithRestart(func() {
			closedNormally := false
			defer func() {
				if closedNormally {
					tm.refreshLoop.Done()
				}
			}()
			// Checked before anything that can panic (time.NewTicker panics on a non-positive period): a loop that is
			// restarted after a panic must return once the manager is closed, or Close would wait for it forever
			if tm.isClosed() {
				closedNormally = true
				return
			}
			ticker := time.NewTicker(time.Duration(tm.config.TopicManagerRefreshPeriodSec) * time.Second)
			defer ticker.Stop()
			for {
				if tm.isClosed() {
					closedNormally = true
					return
				}
				select {
				case <-tm.closed:
					closedNormally = true
					return
				case changes := <-tm.repository.ChangesChannel():
					// listener for destination changes
					tm.changeListener(changes)
				case <-ticker.C:
					// refresh metadata every 10 seconds
					tm.LoadMetadata()
				case <-tm.refreshChan:
					// refreshes triggered by destination changes
					tm.LoadMetadata()
				}
			}
		})
	}
}

// isClosed tells whether Close has begun. A select with several ready cases picks one at random, so the refresh loop asks
// this first: a closed manager must not start another refresh because a queued one happens to be ready as well.
func (tm *TopicManager) isClosed() bool {
	select {
	case <-tm.closed:
		return true
	default:
		return false
	}
}

func (tm *TopicManager) LoadMetadata() {
	// the same cut-off decides which topics are checked for unread messages and which are retired
	staleTopicsCutOff := time.Now().Add(-1 * time.Duration(tm.config.TopicLivenessThresholdHours()) * time.Hour)
	metadata, err := tm.kaftaAdminClient.GetMetadata(nil, true, tm.config.KafkaAdminMetadataTimeoutMs)
	if err != nil {
		metrics.TopicManagerError("load_metadata_error").Inc()
		tm.Errorf("Error getting metadata: %v", err)
	} else {
		topicsLastMessageDates := map[string]*time.Time{}
		if tm.config.StaleTopics {
			topicPartitionOffsets := make(map[kafka.TopicPartition]kafka.OffsetSpec)
			for _, topic := range metadata.Topics {
				t := topic.Topic
				if !strings.HasPrefix(t, "__") {
					for _, partition := range topic.Partitions {
						topicPartitionOffsets[kafka.TopicPartition{Topic: &t, Partition: partition.ID}] = kafka.MaxTimestampOffsetSpec
					}
				}
			}
			start := time.Now()
			res, err := tm.kaftaAdminClient.ListOffsets(tm.ctx, topicPartitionOffsets)
			if err != nil {
				tm.Errorf("Error getting topic offsets: %v", err)
			} else {
				for tp, offset := range res.ResultInfos {
					if offset.Offset >= 0 && offset.Timestamp > 0 {
						lastMessageDate := time.UnixMilli(offset.Timestamp)
						topicsLastMessageDates[*tp.Topic] = &lastMessageDate
					}
				}
				tm.Debugf("Got topic offsets for %d topics in %v", len(topicsLastMessageDates), time.Since(start))
			}
		}

		var topicsWithBacklog types.Set[string]
		if tm.config.StaleTopics {
			topicsWithBacklog = tm.topicsWithBacklog(metadata, topicsLastMessageDates, staleTopicsCutOff)
		}
		tm.processMetadata(metadata, topicsLastMessageDates, topicsWithBacklog, staleTopicsCutOff)
	}
}

// processMetadata starts and stops consumers according to the topics found in Kafka.
// A topic whose newest message is older than the retention is stale and has no consumer, unless it still holds
// unread messages (topicsWithBacklog): those must be read first.
func (tm *TopicManager) processMetadata(metadata *kafka.Metadata, nonEmptyTopics map[string]*time.Time, topicsWithBacklog types.Set[string], staleTopicsCutOff time.Time) {
	tm.Lock()
	defer tm.Unlock()
	start := time.Now()
	for k, v := range nonEmptyTopics {
		tm.topicLastActiveDate[k] = v
	}
	var abandonedTopicsCount float64
	var otherTopicsCount float64
	topicsCountByMode := make(map[string]float64)
	topicsErrorsByMode := make(map[string]float64)

	allTopics := types.NewSet[string]()
	staleTopics := types.NewSet[string]()

	for topic, topicMetadata := range metadata.Topics {
		allTopics.Put(topic)
		if tm.abandonedTopics.Contains(topic) {
			abandonedTopicsCount++
			continue
		}
		var ok bool
		if tm.config.StaleTopics {
			lastMessageDate, ok := tm.topicLastActiveDate[topic]
			if (!ok || lastMessageDate.Before(staleTopicsCutOff)) && !topicsWithBacklog.Contains(topic) {
				staleTopics.Put(topic)
				tm.Debugf("Topic %s is stale. Last message date: %v", topic, lastMessageDate)
				continue
			}
		}
		destinationId, mode, tableName, err := ParseTopicId(topic)
		if err != nil || mode == profilesTopicMode {
			otherTopicsCount++
			continue
		}
		var dstTopics types.Set[string]
		if dstTopics, ok = tm.destinationTopics[destinationId]; !ok {
			dstTopics = types.NewSet[string]()
			tm.destinationTopics[destinationId] = dstTopics
		}
		if !dstTopics.Contains(topic) {
			startConsumer, invalidPartitionsCount := tm.startConsumerOnThisShard(topic, mode, destinationId, tableName, len(topicMetadata.Partitions))
			if invalidPartitionsCount {
				continue
			}
			if startConsumer {
				tm.Debugf("Found topic %s for destination %s and table %s", topic, destinationId, tableName)
				destination := tm.repository.GetDestination(destinationId)
				if destination == nil {
					tm.Debugf("No destination found for topic: %s", topic)
					tm.abandonedTopics.Put(topic)
					continue
				}
				switch mode {
				case "stream":
					streamConsumer, err := NewStreamConsumer(tm.repository, destination, topic, tm.config, tm.kafkaConfig, tm.streamProducer, tm.eventsLogService, tm)
					if err != nil {
						topicsErrorsByMode[mode]++
						tm.SystemErrorf("Failed to create consumer for destination topic: %s: %v", topic, err)
						continue
					} else {
						tm.Infof("Stream consumer for destination topic %s was started.", topic)
					}
					tm.streamConsumers[destinationId] = append(tm.streamConsumers[destinationId], streamConsumer)
				case "batch":
					batchPeriodSec := utils.Nvl(int(bulker.BatchFrequencyOption.Get(destination.streamOptions)*60), tm.config.BatchRunnerPeriodSec)
					// check topic partitions count
					var err error
					if len(topicMetadata.Partitions) > 1 {
						metrics.ConsumerErrors(topic, mode, destinationId, tableName, "invalid_partitions_count").Inc()
						err = fmt.Errorf("Topic has more than 1 partition. Batch Consumer supports only topics with a single partition")
					}
					var batchConsumer *BatchConsumerImpl
					if err == nil {
						batchConsumer, err = NewBatchConsumer(tm.repository, destinationId, batchPeriodSec, topic, tm.config, tm.kafkaConfig, tm.batchProducer, tm.eventsLogService, tm)
					}
					if err != nil {
						topicsErrorsByMode[mode]++
						tm.Errorf("Failed to create batch consumer for destination topic: %s: %v", topic, err)
						continue
					}
					tm.batchConsumers[destinationId] = append(tm.batchConsumers[destinationId], batchConsumer)
					_, err = tm.cron.AddBatchConsumer(destinationId, batchConsumer)
					if err != nil {
						topicsErrorsByMode[mode]++
						batchConsumer.Retire()
						tm.Errorf("Failed to schedule consumer for destination topic: %s: %v", topic, err)
						continue
					} else {
						tm.Debugf("Consumer for destination topic %s was scheduled with batch period %ds.", topic, batchConsumer.BatchPeriodSec())
					}
				case retryTopicMode:
					retryPeriodSec := utils.Nvl(int(bulker.RetryFrequencyOption.Get(destination.streamOptions)*60), tm.config.BatchRunnerRetryPeriodSec)
					retryConsumer, err := NewRetryConsumer(tm.repository, destinationId, retryPeriodSec, topic, tm.config, tm.kafkaConfig, tm.batchProducer, tm)
					if err != nil {
						topicsErrorsByMode[mode]++
						tm.Errorf("Failed to create retry consumer for destination topic: %s: %v", topic, err)
						continue
					}
					tm.retryConsumers[destinationId] = append(tm.retryConsumers[destinationId], retryConsumer)
					_, err = tm.cron.AddBatchConsumer(destinationId, retryConsumer)
					if err != nil {
						topicsErrorsByMode[mode]++
						retryConsumer.Retire()
						tm.Errorf("Failed to schedule retry consumer for destination topic: %s: %v", topic, err)
						continue
					} else {
						tm.Infof("Retry consumer for destination topic %s was scheduled with batch period %ds", topic, retryConsumer.BatchPeriodSec())
					}
				case deadTopicMode:
					tm.Debugf("Found topic %s for 'dead' events", topic)
				default:
					topicsErrorsByMode[mode]++
					tm.Errorf("Unknown stream mode: %s for topic: %s", mode, topic)
				}
				topicsCountByMode[mode]++
			}
			dstTopics.Put(topic)
		}
	}
	for _, destination := range tm.repository.GetDestinations() {
		dstTopics, hasTopics := tm.destinationTopics[destination.Id()]
		for mode, config := range tm.requiredDestinationTopics {
			topicId, _ := MakeTopicId(destination.Id(), mode, allTablesToken, tm.config.KafkaTopicPrefix, 0, false)
			if (!hasTopics || !dstTopics.Contains(topicId)) && !staleTopics.Contains(topicId) {
				//tm.Debugf("Creating topic %s for destination %s", topicId, destination.Id())
				err := tm.createDestinationTopic(topicId, config)
				if err != nil {
					tm.Errorf("Failed to create topic %s for destination %s: %v", topicId, destination.Id(), err)
				}
			}
		}
		for topic := range dstTopics {
			if staleTopics.Contains(topic) {
				destinationId, mode, _, _ := ParseTopicId(topic)
				tm.Infof("Removing consumer for stale topic: %s", topic)
				switch mode {
				case "stream":
					tm.streamConsumers[destinationId] = ExcludeConsumerForTopic(tm.streamConsumers[destinationId], topic, tm.cron)
				case "batch":
					tm.batchConsumers[destinationId] = ExcludeConsumerForTopic(tm.batchConsumers[destinationId], topic, tm.cron)
				case retryTopicMode:
					tm.retryConsumers[destinationId] = ExcludeConsumerForTopic(tm.retryConsumers[destinationId], topic, tm.cron)
				}
				dstTopics.Remove(topic)
			}
		}
		if destination.config.Special == "backup" || destination.config.Special == "metrics" || destination.config.Special == "otlp" {
			// create predefined tables for special kind of destinations: backup, metrics and otlp
			tables := []string{destination.config.Special}
			if destination.config.Special == "metrics" {
				tables = append(tables, "active_incoming")
			}
			if destination.config.Special == "otlp" {
				// live-events observability export (JITSU-138): events-log write sites
				// produce export envelopes into this topic
				tables = []string{"live_events"}
			}
			for _, table := range tables {
				topicId, _ := MakeTopicId(destination.Id(), "batch", table, tm.config.KafkaTopicPrefix, 0, false)
				if (!hasTopics || !dstTopics.Contains(topicId)) && !staleTopics.Contains(topicId) {
					tm.Infof("Creating topic %s for destination %s", topicId, destination.Id())
					err := tm.createDestinationTopic(topicId, nil)
					if err != nil {
						tm.Errorf("Failed to create topic %s for destination %s: %v", topicId, destination.Id(), err)
					}
				}
			}
		}
	}
	tm.allTopics = allTopics
	tm.staleTopics = staleTopics
	err := tm.ensureTopic(tm.config.KafkaDestinationsTopicName, tm.config.KafkaDestinationsTopicPartitions,
		map[string]string{
			"retention.ms": fmt.Sprint(tm.config.KafkaTopicRetentionHours * 60 * 60 * 1000),
			"segment.ms":   fmt.Sprint(tm.config.KafkaTopicSegmentHours * 60 * 60 * 1000),
		})
	if err != nil {
		metrics.TopicManagerError("destination-topic_error").Inc()
		tm.SystemErrorf("Failed to create destination topic [%s]: %v", tm.config.KafkaDestinationsTopicName, err)
	}
	if err != nil {
		metrics.TopicManagerError("destination-topic_error").Inc()
		tm.SystemErrorf("Failed to create multi-threaded destination topic [%s]: %v", tm.config.KafkaDestinationsTopicName, err)
	}
	err = tm.ensureTopic(tm.config.KafkaDestinationsDeadLetterTopicName, 1, map[string]string{
		"cleanup.policy": "delete,compact",
		"retention.ms":   fmt.Sprint(tm.config.KafkaDeadTopicRetentionHours * 60 * 60 * 1000),
		"segment.ms":     fmt.Sprint(tm.config.KafkaTopicSegmentHours * 60 * 60 * 1000),
	})
	if err != nil {
		metrics.TopicManagerError("destination-topic_error").Inc()
		tm.SystemErrorf("Failed to create destination dead letter topic [%s]: %v", tm.config.KafkaDestinationsDeadLetterTopicName, err)
	}
	destinationsRetryTopicName := tm.config.KafkaDestinationsRetryTopicName
	err = tm.ensureTopic(destinationsRetryTopicName, 1, map[string]string{
		"cleanup.policy": "delete,compact",
		"segment.bytes":  fmt.Sprint(tm.config.KafkaRetryTopicSegmentBytes),
		"retention.ms":   fmt.Sprint(tm.config.KafkaRetryTopicRetentionHours * 60 * 60 * 1000),
		"segment.ms":     fmt.Sprint(tm.config.KafkaTopicSegmentHours * 60 * 60 * 1000),
	})
	if err != nil {
		metrics.TopicManagerError("destination-topic_error").Inc()
		tm.SystemErrorf("Failed to create destination retry topic [%s]: %v", destinationsRetryTopicName, err)
	}
	if tm.enableConsumers {
		startRetryConsumer, _ := tm.startConsumerOnThisShard(destinationsRetryTopicName, retryTopicMode, "", "", len(metadata.Topics[destinationsRetryTopicName].Partitions))
		if _, dstRetryCnsmrStarted := tm.retryConsumers[destinationsRetryTopicName]; !dstRetryCnsmrStarted && startRetryConsumer {
			retryPeriodSec := tm.config.BatchRunnerRetryPeriodSec
			retryConsumer, err := NewRetryConsumer(nil, "", retryPeriodSec, destinationsRetryTopicName, tm.config, tm.kafkaConfig, tm.batchProducer, tm)
			if err != nil {
				tm.SystemErrorf("Failed to create retry consumer for destination topic: %s: %v", destinationsRetryTopicName, err)
			} else {
				tm.retryConsumers[destinationsRetryTopicName] = append(tm.retryConsumers[destinationsRetryTopicName], retryConsumer)
				_, err = tm.cron.AddBatchConsumer(fmt.Sprintf("%s_%d", destinationsRetryTopicName, tm.shardNumber), retryConsumer)
				if err != nil {
					retryConsumer.Retire()
					tm.SystemErrorf("Failed to schedule retry consumer for destination topic: %s: %v", destinationsRetryTopicName, err)
				} else {
					tm.Infof("Retry consumer for destination topic %s was scheduled with batch period %ds", destinationsRetryTopicName, retryConsumer.BatchPeriodSec())
				}
			}
		}
	}

	for mode, count := range topicsCountByMode {
		metrics.TopicManagerDestinations(mode, "success").Set(count)
	}
	for mode, count := range topicsErrorsByMode {
		metrics.TopicManagerDestinations(mode, "error").Set(count)
	}
	metrics.TopicManagerAbandonedTopics.Set(abandonedTopicsCount)
	metrics.TopicManagerAllTopics.Set(float64(allTopics.Size()))
	metrics.TopicManagerStaleTopics.Set(float64(staleTopics.Size()))
	tm.Debugf("[topic-manager] Refreshed metadata in %v", time.Since(start))
	tm.ready = true
	tm.updatedAt = time.Now()
}

// startConsumerOnThisShard checks that the topic partitions count is compatible with the shards count
// and returns true when a consumer for the topic must be started on the current instance's shard.
// retry consumers support multi-partition topics: a consumer is started on a separate shard for each partition.
// for other modes a single consumer is started on the shard selected by the topic name hash
func (tm *TopicManager) startConsumerOnThisShard(topic, mode, destinationId, tableName string, partitions int) (startConsumer, invalidPartitionsCount bool) {
	partitionsCount := uint64(1)
	shardsCount := uint64(tm.config.ShardsCount)
	if mode == retryTopicMode {
		partitionsCount = uint64(max(partitions, 1))
		if partitionsCount > shardsCount {
			metrics.ConsumerErrors(topic, mode, destinationId, tableName, "invalid_partitions_count").Inc()
			tm.SystemErrorf("Topic %s has %d partitions - more than shards count: %d. Some partitions may not be consumed", topic, partitionsCount, shardsCount)
			return false, true
		}
	}
	if !tm.enableConsumers {
		return false, false
	}
	hash := uint64(utils.HashStringInt(topic))
	for i := uint64(0); i < partitionsCount; i++ {
		if (hash+i)%shardsCount == uint64(tm.shardNumber) {
			return true, false
		}
	}
	return false, false
}

func ExcludeConsumerForTopic[T Consumer](consumers []T, topicId string, cron *Cron) []T {
	newConsumers := make([]T, 0, len(consumers))
	for _, consumer := range consumers {
		if consumer.TopicId() != topicId {
			newConsumers = append(newConsumers, consumer)
		} else {
			//if consumer instance of BatchConsumer
			batchConsumer, ok := any(consumer).(BatchConsumer)
			if ok {
				cron.RemoveBatchConsumer(batchConsumer)
			}
			consumer.Retire()
		}

	}
	return newConsumers
}

func (tm *TopicManager) changeListener(changes RepositoryChange) {
	for _, changedDst := range changes.ChangedDestinations {
		tm.Lock()
		for _, consumer := range tm.batchConsumers[changedDst.Id()] {
			batchPeriodSec := utils.Nvl(int(bulker.BatchFrequencyOption.Get(changedDst.streamOptions)*60), tm.config.BatchRunnerPeriodSec)
			if consumer.BatchPeriodSec() != batchPeriodSec {
				consumer.UpdateBatchPeriod(batchPeriodSec)
				_, err := tm.cron.ReplaceBatchConsumer(changedDst.Id(), consumer)
				if err != nil {
					metrics.TopicManagerError("reschedule_batch_consumer_error").Inc()
					consumer.Retire()
					tm.SystemErrorf("Failed to re-schedule consumer for destination topic: %s: %v", consumer.TopicId(), err)
					continue
				}
				tm.Infof("Consumer for destination topic %s was re-scheduled with new batch period %d", consumer.TopicId(), consumer.BatchPeriodSec())
			}
		}
		for _, consumer := range tm.retryConsumers[changedDst.Id()] {
			retryPeriodSec := utils.Nvl(int(bulker.RetryFrequencyOption.Get(changedDst.streamOptions)*60), tm.config.BatchRunnerRetryPeriodSec)
			if consumer.BatchPeriodSec() != retryPeriodSec {
				consumer.UpdateBatchPeriod(retryPeriodSec)
				_, err := tm.cron.ReplaceBatchConsumer(changedDst.Id(), consumer)
				if err != nil {
					metrics.TopicManagerError("reschedule_batch_consumer_error").Inc()
					consumer.Retire()
					tm.SystemErrorf("Failed to re-schedule consumer for destination topic: %s: %v", consumer.TopicId(), err)
					continue
				}
				tm.Infof("Consumer for destination topic %s was re-scheduled with new batch period %d", consumer.TopicId(), consumer.BatchPeriodSec())
			}
		}
		for _, consumer := range tm.streamConsumers[changedDst.Id()] {
			err := consumer.UpdateDestination(changedDst)
			if err != nil {
				metrics.TopicManagerError("update_stream_consumer_error").Inc()
				tm.SystemErrorf("Failed to re-create consumer for destination topic: %s: %v", consumer.TopicId(), err)
				continue
			}
		}
		tm.Unlock()
	}
	for _, deletedDstId := range changes.RemovedDestinationIds {
		tm.Lock()
		for _, consumer := range tm.batchConsumers[deletedDstId] {
			tm.cron.RemoveBatchConsumer(consumer)
			consumer.Retire()
			delete(tm.batchConsumers, deletedDstId)
		}
		for _, consumer := range tm.retryConsumers[deletedDstId] {
			tm.cron.RemoveBatchConsumer(consumer)
			consumer.Retire()
			delete(tm.retryConsumers, deletedDstId)
		}
		for _, consumer := range tm.streamConsumers[deletedDstId] {
			consumer.Retire()
			delete(tm.streamConsumers, deletedDstId)
		}
		delete(tm.destinationTopics, deletedDstId)
		tm.Unlock()
	}
	if len(changes.AddedDestinations) > 0 {
		tm.Lock()
		tm.abandonedTopics.Clear()
		tm.Unlock()
	}
}

// IsReady returns true if topic manager is ready to serve requests
func (tm *TopicManager) IsReady() bool {
	tm.Lock()
	defer tm.Unlock()
	return tm.ready
}

func (tm *TopicManager) UpdatedAt() time.Time {
	tm.Lock()
	defer tm.Unlock()
	return tm.updatedAt
}

//// GetTopicsSlice returns topics for destinationId
//func (tm *TopicManager) GetTopicsSlice(destinationId string) []string {
//	tm.Lock()
//	defer tm.Unlock()
//	if set, ok := tm.topics[destinationId]; ok {
//		return set.ToSlice()
//	}
//	return nil
//}

//// GetTopics returns topics for destinationId
//func (tm *TopicManager) GetTopics(destinationId string) utils.Set[string] {
//	tm.Lock()
//	defer tm.Unlock()
//	if set, ok := tm.topics[destinationId]; ok {
//		return set.Clone()
//	}
//	return nil
//}

// EnsureDestinationTopic creates destination topic if it doesn't exist
func (tm *TopicManager) EnsureDestinationTopic(topicId string) error {
	if !tm.config.EnableConsumers {
		_, ok := tm.topicCache.Load(topicId)
		if ok {
			return nil
		}
		tm.Lock()
		defer tm.Unlock()
		meta, err := tm.kaftaAdminClient.GetMetadata(&topicId, false, tm.config.KafkaAdminMetadataTimeoutMs)
		if err != nil {
			tm.SystemErrorf("Error getting metadata for topic %s: %v", topicId, err)
		}
		m, ok := meta.Topics[topicId]
		if ok && len(m.Partitions) > 0 && m.Error.Code() == kafka.ErrNoError {
			tm.topicCache.Store(topicId, true)
			return nil
		}
		err = tm.createDestinationTopic(topicId, nil)
		if err == nil {
			time.Sleep(500 * time.Millisecond) // wait for topic to be propagated
			tm.topicCache.Store(topicId, true)
			return nil
		}
		return err
	} else {
		tm.Lock()
		if !tm.allTopics.Contains(topicId) {
			tm.Unlock()
			err := tm.createDestinationTopic(topicId, nil)
			time.Sleep(500 * time.Millisecond) // wait for topic to be propagated
			return err
		} else {
			tm.Unlock()
		}
		return nil
	}
}

// ensureTopic creates topic if it doesn't exist
func (tm *TopicManager) ensureTopic(topicId string, partitions int, config map[string]string) error {
	if !tm.allTopics.Contains(topicId) {
		return tm.createTopic(topicId, partitions, config)
	} else if !tm.ready && partitions > 1 {
		//check topic partitions count and increase when necessary
		meta, err := tm.kaftaAdminClient.GetMetadata(&topicId, false, tm.config.KafkaAdminMetadataTimeoutMs)
		if err != nil {
			tm.SystemErrorf("Error getting metadata for topic %s: %v", topicId, err)
		}
		m, ok := meta.Topics[topicId]
		if ok {
			currentPartitionsCount := len(m.Partitions)
			if partitions > currentPartitionsCount {
				tm.Infof("Topic %s has %d partitions. Increasing to %d", topicId, currentPartitionsCount, partitions)
				_, err = tm.kaftaAdminClient.CreatePartitions(tm.ctx, []kafka.PartitionsSpecification{
					{
						Topic:      topicId,
						IncreaseTo: partitions,
					},
				})
				if err != nil {
					tm.SystemErrorf("Error increasing partitions for topic %s: %v", topicId, err)
				}
			}
		}
	}
	return nil
}

//// Remove all topics for destination
//func (tm *TopicManager) RemoveTopics(destinationId string) {
//	tm.Lock()
//	defer tm.Unlock()
//	if set, ok := tm.topics[destinationId]; ok {
//		for topic, _ := range set {
//			_, err := tm.kaftaAdminClient.DeleteTopics([]string{topic})
//			if err != nil {
//				logging.Errorf("[topic-manager] Error deleting topic %s: %v", topic, err)
//			}
//		}
//		delete(tm.topics, destinationId)
//	}
//}

// createDestinationTopic creates topic for destination
func (tm *TopicManager) createDestinationTopic(topic string, config map[string]string) error {
	id, mode, tableName, err := ParseTopicId(topic)
	errorType := ""
	defer func() {
		if errorType != "" {
			metrics.TopicManagerCreate(topic, id, mode, tableName, "error", errorType).Inc()
		} else {
			metrics.TopicManagerCreate(topic, id, mode, tableName, "success", "").Inc()
		}
	}()
	if err != nil {
		errorType = "invalid topic name"
		return tm.NewError("invalid topic name %s", topic)
	}
	switch mode {
	case "stream", "batch", deadTopicMode, retryTopicMode, profilesTopicMode:
		// ok
	default:
		errorType = "unknown stream mode"
		return tm.NewError("Unknown stream mode: %s for topic: %s", mode, topic)
	}
	topicConfig := map[string]string{
		"retention.ms":     fmt.Sprint(tm.config.KafkaTopicRetentionHours * 60 * 60 * 1000),
		"segment.ms":       fmt.Sprint(tm.config.KafkaTopicSegmentHours * 60 * 60 * 1000),
		"compression.type": tm.config.KafkaTopicCompression,
	}
	utils.MapPutAll(topicConfig, config)
	topicRes, err := tm.kaftaAdminClient.CreateTopics(tm.ctx, []kafka.TopicSpecification{
		{
			Topic:         topic,
			NumPartitions: 1,
			//TODO  get broker count from admin
			ReplicationFactor: tm.config.KafkaTopicReplicationFactor,
			Config:            topicConfig,
		},
	})
	if err != nil {
		errorType = "kafka error"
		if err, ok := err.(kafka.Error); ok {
			errorType = metrics.KafkaErrorCode(err)
		}
		return tm.NewError("Error creating topic %s: %v", topic, err)
	}
	for _, res := range topicRes {
		if res.Error.Code() != kafka.ErrNoError && res.Error.Code() != kafka.ErrTopicAlreadyExists {
			errorType = metrics.KafkaErrorCode(res.Error)
			return tm.NewError("Error creating topic %s: %v", res.Topic, res.Error)
		}
	}
	tm.Infof("Created topic: %s", topic)
	tm.Refresh()
	return nil
}

// createTopic creates topic for any purpose
func (tm *TopicManager) createTopic(topic string, partitions int, config map[string]string) error {
	errorType := ""
	defer func() {
		if errorType != "" {
			metrics.TopicManagerCreate(topic, "", "", "", "error", errorType).Inc()
		} else {
			metrics.TopicManagerCreate(topic, "", "", "", "success", "").Inc()
		}
	}()
	topicConfig := map[string]string{
		"compression.type": tm.config.KafkaTopicCompression,
		"retention.ms":     fmt.Sprint(tm.config.KafkaTopicRetentionHours * 60 * 60 * 1000),
		"segment.ms":       fmt.Sprint(tm.config.KafkaTopicSegmentHours * 60 * 60 * 1000),
	}
	utils.MapPutAll(topicConfig, config)
	topicRes, err := tm.kaftaAdminClient.CreateTopics(tm.ctx, []kafka.TopicSpecification{
		{
			Topic:         topic,
			NumPartitions: partitions,
			//TODO  get broker count from admin
			ReplicationFactor: tm.config.KafkaTopicReplicationFactor,
			Config:            topicConfig,
		},
	})
	if err != nil {
		errorType = "kafka error"
		if err, ok := err.(kafka.Error); ok {
			errorType = metrics.KafkaErrorCode(err)
		}
		return tm.NewError("Error creating topic %s: %v", topic, err)
	}
	for _, res := range topicRes {
		if res.Error.Code() != kafka.ErrNoError && res.Error.Code() != kafka.ErrTopicAlreadyExists {
			errorType = metrics.KafkaErrorCode(res.Error)
			return tm.NewError("Error creating topic %s: %v", res.Topic, res.Error)
		}
	}
	time.Sleep(1000 * time.Millisecond) // wait for topic to be propagated
	tm.Infof("Created topic: %s", topic)
	tm.Refresh()
	return nil
}

func (tm *TopicManager) RetryTopicConfig() map[string]string {
	return map[string]string{
		"cleanup.policy": "delete,compact",
		"segment.bytes":  fmt.Sprint(tm.config.KafkaRetryTopicSegmentBytes),
		"retention.ms":   fmt.Sprint(tm.config.KafkaRetryTopicRetentionHours * 60 * 60 * 1000),
		"segment.ms":     fmt.Sprint(tm.config.KafkaTopicSegmentHours * 60 * 60 * 1000),
	}
}

func (tm *TopicManager) Refresh() {
	if tm.config.EnableConsumers {
		select {
		case tm.refreshChan <- true:
		default:
		}
	}
}

func (tm *TopicManager) Close() error {
	if tm == nil {
		return nil
	}
	close(tm.closed)
	tm.cancelCtx()
	// the refresh loop may be inside a Kafka call: let it finish before anything it uses is released
	tm.refreshLoop.Wait()
	// no background check starts after this point; wait for the one that runs before releasing what it uses
	tm.Lock()
	tm.backlogClosing = true
	tm.Unlock()
	tm.backlogWorker.Wait()
	close(tm.refreshChan)
	if tm.backlogAdminClient != nil {
		tm.backlogAdminClient.Close()
	}
	if tm.backlogConsumer != nil {
		_ = tm.backlogConsumer.Close()
	}
	tm.kaftaAdminClient.Close()
	//close all batch consumers
	tm.Lock()
	defer tm.Unlock()
	for _, consumers := range tm.batchConsumers {
		for _, consumer := range consumers {
			consumer.Retire()
		}
	}
	for _, consumers := range tm.retryConsumers {
		for _, consumer := range consumers {
			consumer.Retire()
		}
	}
	for _, consumers := range tm.streamConsumers {
		for _, consumer := range consumers {
			consumer.Retire()
		}
	}
	return nil
}

func ParseTopicId(topic string) (destinationId, mode, tableName string, err error) {
	// "some.random.prefix.in.id.(.*).m.(.*).(t|b64).(.*)"  -> ["some.random.prefix.in.id", "(.*).m.(.*).(t|b64).(.*)"]
	topicSplit := strings.SplitAfter(topic, "in.id.")

	if len(topicSplit) != 2 {
		err = fmt.Errorf("topic name %s doesn't match pattern %s", topic, topicPattern.String())

		return
	}

	// "(.*).m.(.*).(t|b64).(.*)"
	usefulTopicInfo := topicSplit[1]

	// "(.*).m.(.*).(t|b64).(.*).p.(.*)"
	topicGroups := strings.SplitN(usefulTopicInfo, ".", 5)
	if len(topicGroups) == 5 {
		m := topicGroups[1]
		tableEncoding := topicGroups[3]
		if m != "m" || (tableEncoding != "t" && tableEncoding != "b64") {
			err = fmt.Errorf("topic name %s doesn't match pattern %s", topic, topicPattern.String())
			return
		}
		destinationId = topicGroups[0]
		mode = topicGroups[2]
		namegroups := strings.Split(topicGroups[4], ".p.")
		tableName = namegroups[0]
		if tableEncoding == "b64" {
			b, err := base64.RawURLEncoding.DecodeString(tableName)
			if err != nil {
				return "", "", "", fmt.Errorf("error decoding table name from topic: %s: %v", topic, err)
			}
			tableName = string(b)
		}
	} else {
		err = fmt.Errorf("topic name %s doesn't match pattern %s", topic, topicPattern.String())
	}
	return
}

func MakeTopicId(destinationId, mode, tableName, prefix string, partition int, checkLength bool) (string, error) {
	validName := true
	if mode == retryTopicMode || mode == deadTopicMode {
		tableName = allTablesToken
	} else {
		validName = IsValidTopicName(tableName)
	}
	topicId := ""
	if !validName {
		tableName = base64.RawURLEncoding.EncodeToString([]byte(tableName))
		topicId = prefix + "in.id." + destinationId + ".m." + mode + ".b64." + tableName
	} else {
		topicId = prefix + "in.id." + destinationId + ".m." + mode + ".t." + tableName
	}
	if partition > 0 {
		topicId += fmt.Sprintf(".p.%d", partition)
	}
	if checkLength && len(topicId) > topicLengthLimit {
		return "", fmt.Errorf("topic name %s length %d exceeds limit (%d). Please choose shorter table name. Recommended table name length is <= 63 symbols", topicId, len(topicId), topicLengthLimit)
	}
	return topicId, nil
}

func IsValidTopicName(str string) bool {
	for _, symbol := range str {
		if !utils.IsLetterOrNumber(symbol) && symbol != '_' && symbol != '-' && symbol != '.' {
			return false
		}
	}
	return true
}
