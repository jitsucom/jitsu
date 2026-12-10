import { ProfileBuilder } from "@jitsu/destination-functions";
import { kafkaAdmin, kafkaCredentials, kafkaSettings, topicName } from "./kafka";
import PQueue from "p-queue";
import { getLog, parseNumber } from "juava";
import { KafkaJS } from "@confluentinc/kafka-javascript";
import { getServerEnv } from "../serverEnv";

const serverEnv = getServerEnv();
const concurrency = parseNumber(serverEnv.CONCURRENCY, 10);
const instancesCount = parseNumber(serverEnv.INSTANCES_COUNT, 1);

interface PriorityConsumer {
  start(): Promise<void>;
  close(): Promise<void>;
}

type ProfileId = string;
type RateLimitWindow = {
  activated: boolean;
};

export function createPriorityConsumer(
  profileBuilder: ProfileBuilder,
  priorityLevels: number,
  profileTask: (profileId: string, priority: number) => () => Promise<void>
): PriorityConsumer {
  const pbLongId = `${profileBuilder.workspaceId}-${profileBuilder.id}-v${profileBuilder.version}`;
  const log = getLog(`pb-${pbLongId}`);
  const consumers: KafkaJS.Consumer[] = [];
  let closed = false;
  const rateLimitWindows: Record<ProfileId, RateLimitWindow> = {};
  const queue = new PQueue({ concurrency });

  const closeQueue = async () => {
    await queue.onIdle();
  };

  async function rateLimitedExecution(
    key: string,
    task: () => Promise<void>,
    intervalMs: number = 1000 * 30
  ): Promise<void> {
    const rateLimitWindow = rateLimitWindows[key];
    // First event for key or event after a long pause (more than intervalMs)
    if (!rateLimitWindow) {
      const newRateLimitWindow: RateLimitWindow = {
        activated: false,
      };
      rateLimitWindows[key] = newRateLimitWindow;
      let timeout: NodeJS.Timeout;
      // The newRateLimitWindow collapses all events received for a key in the last intervalMs into the one
      // timer will execute the one in that case
      timeout = setTimeout(() => {
        if (!newRateLimitWindow.activated) {
          // No events received in the last intervalMs. Removing the rate limit window
          log.atDebug().log(`Deactivating rate limit window for ${key}`);
          clearTimeout(timeout);
          delete rateLimitWindows[key];
        } else {
          // reset the timer and newRateLimitWindow state
          timeout.refresh();
          newRateLimitWindow.activated = false;
          // execute the task
          task();
        }
      }, intervalMs);
      // First event for key or event after a long pause (more than intervalMs). Execute the task right away
      await task();
    } else if (!rateLimitWindow.activated) {
      // Event received for key during the intervalMs. Activate the rate limit window
      // Task will be executed after interval ends
      log.atDebug().log(`Activating rate limit window for ${key}`);
      rateLimitWindow.activated = true;
    } else {
      log.atDebug().log(`Rate limit window for ${key} is already activated`);
    }
  }

  return {
    async start(): Promise<void> {
      for (let i = 0; i < priorityLevels && !closed; i++) {
        const sizeCap = concurrency * (1 - i / 10);
        const topic = topicName(profileBuilder.id, i);
        kafkaAdmin.createTopic(
          {
            topic,
            num_partitions: instancesCount,
            replication_factor: kafkaSettings.topicReplicationFactor,
            config: {
              "cleanup.policy": "compact,delete",
              "retention.ms": kafkaSettings.topicRetentionMs.toString(),
              "segment.ms": kafkaSettings.topicSegmentMs.toString(),
            },
          },
          e => {
            if (!e) {
              log.atInfo().log(`Topic ${topic} created`);
            } else if (e.code !== 36) {
              log
                .atError()
                .withCause(e)
                .log(`Failed to create topic ${topic} : ${JSON.stringify(e)}`);
            } else {
              log.atDebug().log(`Topic ${topic} already exists`);
            }
          }
        );

        const consumer = new KafkaJS.Kafka({}).consumer({
          "bootstrap.servers": kafkaCredentials.brokers.join(","),
          "group.id": "profile-builder-" + profileBuilder.id,
        });

        // close() must also disconnect clients that are still retrying their initial connection.
        consumers.push(consumer);
        try {
          await consumer.connect();
          if (closed) {
            await consumer.disconnect();
            return;
          }
          await consumer.subscribe({ topics: [topic] });
        } catch (e) {
          if (closed) return;
          throw e;
        }
        if (closed) return;

        consumer.run({
          eachMessage: async ({ message }) => {
            const profileId = message.key?.toString();
            if (!profileId) {
              log.atError().log("Message without key");
              return;
            }
            await queue.onSizeLessThan(sizeCap);
            queue
              .add(
                async () => {
                  await rateLimitedExecution(profileId, profileTask(profileId, i), 1000 * 30);
                },
                { priority: priorityLevels - i }
              )
              .catch(e => {
                log.atError().withCause(e).log("Failed to process message");
              });
          },
        });
      }
    },

    async close(): Promise<void> {
      closed = true;
      log.atInfo().log("Closing consumers...");
      await Promise.all(consumers.map(consumer => consumer.disconnect()));
      log.atInfo().log("Closing priority queue...");
      await closeQueue();
      log.atInfo().log("Consumers closed");
    },
  };
}

export type TopicsReport = Record<
  string,
  Record<number, { highOffset: number; offset: number; previousOffset?: number }>
>;
