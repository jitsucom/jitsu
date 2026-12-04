package app

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	bulker "github.com/jitsucom/bulker/bulkerlib"
	"github.com/stretchr/testify/require"
)

func TestRetryRecoveryKafka(t *testing.T) {
	if os.Getenv("BULKER_LOCAL_KAFKA_TEST") != "1" {
		t.Skip("set BULKER_LOCAL_KAFKA_TEST=1 with disposable Kafka on localhost:29092")
	}
	base := kafka.ConfigMap{"bootstrap.servers": "127.0.0.1:29092"}
	ids := []string{"first", "second", "third"}
	setup := func(t *testing.T) (*RetryConsumer, string) {
		t.Helper()
		input := fmt.Sprintf("bulker-retry-%d", time.Now().UnixNano())
		output := input + "-original"
		admin, err := kafka.NewAdminClient(&base)
		require.NoError(t, err)
		t.Cleanup(admin.Close)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		results, err := admin.CreateTopics(ctx, []kafka.TopicSpecification{
			{Topic: input, NumPartitions: 1, ReplicationFactor: 1},
			{Topic: output, NumPartitions: 1, ReplicationFactor: 1},
		})
		require.NoError(t, err)
		for _, result := range results {
			require.Equal(t, kafka.ErrNoError, result.Error.Code(), result.String())
		}
		cfg := &Config{BatchRunnerWaitForMessagesSec: 1, BatchRunnerDefaultBatchSize: 10, RetryConsumerBatchSize: 10}
		cfg.InstanceId = "standby"
		cfg.KafkaSessionTimeoutMs = 6000
		cfg.KafkaMaxPollIntervalMs = 120000
		cfg.KafkaFetchMessageMaxBytes = 1048576
		cfg.KafkaConsumerPartitionsAssigmentStrategy = "range"
		cfg.KafkaTopicCompression = "none"
		cfg.ProducerQueueSize = 100
		cfg.ProducerBatchSize = 16384
		rc, err := NewRetryConsumer(nil, "", 300, input, cfg, &base, nil, nil)
		require.NoError(t, err)
		t.Cleanup(func() { _ = rc.close() })
		rc.consumerConfig["group.instance.id"] = "z-standby"
		return rc, output
	}
	send := func(t *testing.T, input, output string, events []string) {
		t.Helper()
		producer, err := kafka.NewProducer(&base)
		require.NoError(t, err)
		defer producer.Close()
		for _, id := range events {
			delivered := make(chan kafka.Event, 1)
			require.NoError(t, producer.Produce(&kafka.Message{
				TopicPartition: kafka.TopicPartition{Topic: &input, Partition: 0},
				Key:            []byte(id), Value: []byte(id),
				Headers: []kafka.Header{{Key: originalTopicHeader, Value: []byte(output)}, {Key: retriesCountHeader, Value: []byte("0")}},
			}, delivered))
			select {
			case event := <-delivered:
				require.NoError(t, event.(*kafka.Message).TopicPartition.Error)
			case <-time.After(5 * time.Second):
				t.Fatal("timed out producing input")
			}
		}
	}
	committed := func(t *testing.T, rc *RetryConsumer) kafka.Offset {
		t.Helper()
		observer, err := kafka.NewConsumer(&kafka.ConfigMap{"bootstrap.servers": base["bootstrap.servers"], "group.id": rc.topicId})
		require.NoError(t, err)
		defer observer.Close()
		offsets, err := observer.Committed([]kafka.TopicPartition{{Topic: &rc.topicId, Partition: 0}}, 5000)
		require.NoError(t, err)
		require.Len(t, offsets, 1)
		require.NoError(t, offsets[0].Error)
		return offsets[0].Offset
	}
	outputIDs := func(t *testing.T, topic string, want int) []string {
		t.Helper()
		reader, err := kafka.NewConsumer(&kafka.ConfigMap{
			"bootstrap.servers": base["bootstrap.servers"], "group.id": topic + "-probe", "isolation.level": "read_committed",
		})
		require.NoError(t, err)
		defer reader.Close()
		require.NoError(t, reader.Assign([]kafka.TopicPartition{{Topic: &topic, Partition: 0, Offset: kafka.OffsetBeginning}}))
		var got []string
		for len(got) <= want {
			m, err := reader.ReadMessage(2 * time.Second)
			if err != nil {
				require.ErrorContains(t, err, "Timed out")
				break
			}
			got = append(got, string(m.Value))
		}
		return got
	}

	t.Run("idle member takes over without skipping the first event", func(t *testing.T) {
		rc, output := setup(t)
		send(t, rc.topicId, output, ids)
		owner, err := kafka.NewConsumer(&kafka.ConfigMap{
			"bootstrap.servers": base["bootstrap.servers"], "group.id": rc.topicId, "group.instance.id": "a-owner",
			"partition.assignment.strategy": "range", "session.timeout.ms": 6000, "enable.auto.commit": false,
		})
		require.NoError(t, err)
		defer owner.Close()
		require.NoError(t, owner.SubscribeTopics([]string{rc.topicId}, nil))
		require.Eventually(t, func() bool {
			owner.Poll(100)
			assigned, _ := owner.Assignment()
			return len(assigned) == 1
		}, 10*time.Second, 100*time.Millisecond)

		stopPolling, stopped := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(stopped)
			for {
				select {
				case <-stopPolling:
					return
				default:
					owner.Poll(100)
				}
			}
		}()
		start := time.Now()
		counts, err := rc.ConsumeAll()
		close(stopPolling)
		<-stopped
		t.Logf("idle member returned after %s: %v", time.Since(start), err)
		require.NoError(t, err)
		require.Zero(t, counts.consumed)
		require.Less(t, time.Since(start), 15*time.Second)
		require.Equal(t, kafka.OffsetInvalid, committed(t, rc))
		require.NoError(t, owner.Close())
		rc.pause(false)
		deadline := time.Now().Add(15 * time.Second)
		for counts.retryScheduled == 0 && time.Now().Before(deadline) {
			counts, err = rc.ConsumeAll()
			require.NoError(t, err)
			if counts.retryScheduled == 0 {
				time.Sleep(250 * time.Millisecond)
			}
		}
		require.Equal(t, len(ids), counts.retryScheduled)
		require.Equal(t, kafka.Offset(len(ids)), committed(t, rc))
		require.Equal(t, ids, outputIDs(t, output, len(ids)))
	})

	t.Run("failed transaction replays from committed offsets", func(t *testing.T) {
		rc, output := setup(t)
		send(t, rc.topicId, output, ids[:1])
		_, err := rc.ConsumeAll()
		require.NoError(t, err)
		require.Equal(t, kafka.Offset(1), committed(t, rc))
		_, epoch, err := rc.consumer.assignment(time.Second)
		require.NoError(t, err)
		send(t, rc.topicId, output, ids[1:])

		reader, err := kafka.NewConsumer(&kafka.ConfigMap{
			"bootstrap.servers": base["bootstrap.servers"], "group.id": output + "-fence", "isolation.level": "read_uncommitted",
		})
		require.NoError(t, err)
		defer reader.Close()
		require.NoError(t, reader.Assign([]kafka.TopicPartition{{Topic: &output, Partition: 0, Offset: kafka.OffsetEnd}}))
		_, err = reader.ReadMessage(time.Second)
		require.ErrorContains(t, err, "Timed out")
		fencer, err := kafka.NewProducer(&rc.producerConfig)
		require.NoError(t, err)
		defer fencer.Close()
		rc.waitForMessages = 10 * time.Second
		rc.batchFunc = func(dst *Destination, n, size, bytes, retry int, high int64, updated int, epoch uint64) (BatchCounters, bulker.State, bool, error) {
			return rc.processBatchImpl(dst, n, size, bytes, retry, high+1, updated, epoch)
		}
		type result struct {
			counts BatchCounters
			err    error
		}
		finished := make(chan result, 1)
		go func() {
			counts, err := rc.ConsumeAll()
			finished <- result{counts, err}
		}()
		defer func() { rc.Lock(); rc.Unlock() }()
		message, err := reader.ReadMessage(8 * time.Second)
		require.NoError(t, err)
		require.Equal(t, ids[1], string(message.Value))
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		require.NoError(t, fencer.InitTransactions(ctx))
		failed := <-finished
		t.Logf("retry transaction failed: %v", failed.err)
		require.Error(t, failed.err)
		require.Regexp(t, "failed to (send consumer offset to producer transaction|commit kafka transaction)", failed.err.Error())
		require.Zero(t, failed.counts.retryScheduled)
		require.Equal(t, kafka.Offset(1), committed(t, rc))
		require.Equal(t, ids[:1], outputIDs(t, output, 1))
		_, newEpoch, err := rc.consumer.assignment(5 * time.Second)
		require.NoError(t, err)
		require.Greater(t, newEpoch, epoch, "failed retry must replace the consumer")

		rc.waitForMessages = time.Second
		rc.batchFunc = rc.processBatchImpl
		counts, err := rc.ConsumeAll()
		require.NoError(t, err)
		require.Equal(t, len(ids)-1, counts.retryScheduled)
		require.Equal(t, kafka.Offset(len(ids)), committed(t, rc))
		require.Equal(t, ids, outputIDs(t, output, len(ids)))
	})
}
