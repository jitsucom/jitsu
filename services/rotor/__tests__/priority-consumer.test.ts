import { beforeEach, expect, it, vi } from "vitest";
import type { ProfileBuilder } from "@jitsu/destination-functions";
import { createPriorityConsumer } from "../src/lib/priority-consumer";

const { client, createTopic } = vi.hoisted(() => ({
  client: { connect: vi.fn(), subscribe: vi.fn(), run: vi.fn(), disconnect: vi.fn() },
  createTopic: vi.fn(),
}));

vi.mock("@confluentinc/kafka-javascript", () => ({
  KafkaJS: {
    Kafka: class {
      consumer() {
        return client;
      }
    },
  },
}));
vi.mock("../src/lib/kafka", () => ({
  kafkaAdmin: { createTopic },
  kafkaCredentials: { brokers: ["test"] },
  kafkaSettings: { topicReplicationFactor: 1, topicRetentionMs: 60_000, topicSegmentMs: 30_000 },
  topicName: () => "profiles-test",
}));

const createRunner = () =>
  createPriorityConsumer({ workspaceId: "test", id: "test", version: 1 } as ProfileBuilder, 2, () => async () => {});

beforeEach(() => vi.resetAllMocks());

it("cancels a pending connection when its builder is replaced", async () => {
  const connecting = Promise.withResolvers<void>();
  client.connect.mockReturnValue(connecting.promise);
  client.disconnect.mockImplementation(async () => connecting.reject(new Error("Connect aborted")));

  const runner = createRunner();
  const starting = runner.start();
  await runner.close();
  await starting;

  expect(client.disconnect).toHaveBeenCalledOnce();
  expect(client.subscribe).not.toHaveBeenCalled();
  expect(client.run).not.toHaveBeenCalled();
  expect(createTopic).toHaveBeenCalledOnce();
});

it("never begins consuming if the builder closes during subscription", async () => {
  const subscribing = Promise.withResolvers<void>();
  client.subscribe.mockReturnValue(subscribing.promise);
  const runner = createRunner();
  const starting = runner.start();
  await vi.waitFor(() => expect(client.subscribe).toHaveBeenCalledOnce());
  await runner.close();
  subscribing.resolve();
  await starting;
  await runner.start();

  expect(client.run).not.toHaveBeenCalled();
  expect(createTopic).toHaveBeenCalledOnce();
});
