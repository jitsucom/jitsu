import { execFileSync } from "child_process";
import { createClient } from "@clickhouse/client";
import { GenericContainer, StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClickhouseLogger } from "../src/lib/clickhouse-logger";

// The bug this guards only shows up on 26.x: earlier releases accepted epoch
// milliseconds in DateTime64 columns, 26.x reads a bare integer as seconds and
// stores a year-9999 timestamp. Needs Docker, like the other container-backed
// suites here; skipped rather than failed when there is no runtime to start one.
const dockerAvailable = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const serverEnv = vi.hoisted(() => ({ CLICKHOUSE_URL: "" }));
vi.mock("../src/serverEnv", () => ({ getServerEnv: () => serverEnv }));

let container: StartedTestContainer | undefined;
let reader: ReturnType<typeof createClient> | undefined;

describe.skipIf(!dockerAvailable)("clickhouse logger on ClickHouse 26", () => {
  beforeAll(async () => {
    container = await new GenericContainer("clickhouse/clickhouse-server:26.9.41.4-alpine")
      .withExposedPorts(8123)
      .withEnvironment({ CLICKHOUSE_SKIP_USER_SETUP: "1" })
      .withWaitStrategy(Wait.forHttp("/ping", 8123).forStatusCode(200))
      .withStartupTimeout(60000)
      .start();

    const url = `http://${container.getHost()}:${container.getMappedPort(8123)}`;
    serverEnv.CLICKHOUSE_URL = `${url}/default`;
    reader = createClient({ url, request_timeout: 2000 });

    // Only the columns Rotor inserts positionally; the timestamps are what matters here.
    await reader.command({
      query: `CREATE TABLE events_log (
        timestamp DateTime64(3), actorId LowCardinality(String), type LowCardinality(String),
        level LowCardinality(String), message String
      ) ENGINE = Memory`,
    });
    await reader.command({
      query: `CREATE TABLE dead_letter (
        timestamp DateTime64(3), workspaceId LowCardinality(String), actorId LowCardinality(String),
        type LowCardinality(String), payload String, error String
      ) ENGINE = Memory`,
    });
  }, 90000);

  afterAll(async () => {
    try {
      await reader?.close();
    } finally {
      await container?.stop();
    }
  }, 30000);

  async function readRows(table: "events_log" | "dead_letter") {
    const result = await reader!.query({
      query: `SELECT toString(toUnixTimestamp64Milli(timestamp)) AS timestamp_ms, * EXCEPT (timestamp) FROM ${table}`,
      format: "JSONEachRow",
    });
    return result.json();
  }

  it("stores both buffers with the exact millisecond instant", async () => {
    const timestamp = new Date("2026-01-02T03:04:05.678Z");
    const timestampMs = String(timestamp.getTime());
    const logger = createClickhouseLogger();
    try {
      // Freeze only Date while enqueueing so the flush and ClickHouse use real timers.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(timestamp);
        logger.log("connection-1", "info", "function message");
        logger.deadLetter("workspace-1", "connection-1", "function", "event payload", "event error");
      } finally {
        vi.useRealTimers();
      }

      // Rotor does not wait for the async insert to become visible.
      await vi.waitFor(
        async () => {
          const [logs, deadLetters] = await Promise.all([readRows("events_log"), readRows("dead_letter")]);
          expect(logs).toEqual([
            {
              timestamp_ms: timestampMs,
              actorId: "connection-1",
              type: "function",
              level: "info",
              message: "function message",
            },
          ]);
          expect(deadLetters).toEqual([
            {
              timestamp_ms: timestampMs,
              workspaceId: "workspace-1",
              actorId: "connection-1",
              type: "function",
              payload: "event payload",
              error: "event error",
            },
          ]);
        },
        { timeout: 25000, interval: 250 }
      );
    } finally {
      logger.close();
    }
  }, 30000);
});
