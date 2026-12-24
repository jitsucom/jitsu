import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogLevel } from "juava";
import { createClickhouseLogger } from "../src/lib/clickhouse-logger";

const ch = vi.hoisted(() => {
  const inserts: { table: string; rows: unknown[][] }[] = [];
  return { inserts };
});

vi.mock("@clickhouse/client", () => ({
  createClient: () => ({
    insert: ({ table, values }: any) => {
      const rows: unknown[][] = [];
      ch.inserts.push({ table, rows });
      return new Promise(resolve => {
        values.on("data", (row: unknown[]) => rows.push(row));
        values.on("end", () => resolve({ executed: true }));
      });
    },
    close: () => {},
  }),
}));

vi.mock("juava", () => ({
  getLog: () => ({
    atDebug: () => ({ log: () => {} }),
    atError: () => ({ withCause: () => ({ log: () => {} }) }),
  }),
  getClickhouseConfig: () => ({
    url: "http://localhost:8123",
    username: "default",
    password: "",
    database: "newjitsu_metrics",
  }),
}));

vi.mock("../src/serverEnv", () => ({
  getServerEnv: () => ({}),
  resetServerEnvCache: () => {},
}));

// UTC ISO string with millisecond precision, e.g. 2026-12-06T12:34:56.789Z
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function flushPendingInserts(store: ReturnType<typeof createClickhouseLogger>) {
  await vi.advanceTimersByTimeAsync(5000);
  store.close();
}

describe("createClickhouseLogger", () => {
  beforeEach(() => {
    ch.inserts.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T12:34:56.789Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes function logs with a UTC timestamp string", async () => {
    const store = createClickhouseLogger();
    store.log("connection-id", "info" as LogLevel, { message: "hello" });
    await flushPendingInserts(store);

    expect(ch.inserts).toHaveLength(1);
    expect(ch.inserts[0].table).toBe("events_log");
    const [timestamp, ...rest] = ch.inserts[0].rows[0];
    expect(timestamp).toBe("2026-12-06T12:34:56.789Z");
    expect(timestamp).toMatch(TIMESTAMP);
    expect(rest).toEqual(["connection-id", "function", "info", { message: "hello" }]);
  });

  it("writes dead letters with a UTC timestamp string", async () => {
    const store = createClickhouseLogger();
    store.deadLetter("workspace-id", "connection-id", "type", { payload: 1 }, { reason: "failed" });
    await flushPendingInserts(store);

    expect(ch.inserts).toHaveLength(1);
    expect(ch.inserts[0].table).toBe("dead_letter");
    const [timestamp, ...rest] = ch.inserts[0].rows[0];
    expect(timestamp).toBe("2026-12-06T12:34:56.789Z");
    expect(timestamp).toMatch(TIMESTAMP);
    expect(rest).toEqual(["workspace-id", "connection-id", "type", { payload: 1 }, { reason: "failed" }]);
  });
});
