import http from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "../src/serverEnv";

// JITSU-416: the profile builder replays the logs a functions server returns into the stored logs (builder.ts,
// processProfile). An http-request entry from a functions server on an older version still carries the URL, bodies,
// headers and response: it must be reduced before it is stored.
//
// processProfile is the task the priority consumer runs for a profile id. Kafka, MongoDB and the config repository
// are replaced here; the functions server is a local HTTP server, and the call to it and the replay code are real.

const MARKER = "s3cr3t-JITSU416-marker";

const mocks = vi.hoisted(() => ({
  profileTask: undefined as undefined | ((profileId: string, priority: number) => () => Promise<void>),
}));

vi.mock("../src/lib/priority-consumer", () => ({
  createPriorityConsumer: (_pb: any, _levels: number, profileTask: any) => {
    mocks.profileTask = profileTask;
    return { start: async () => {}, close: async () => {} };
  },
}));
vi.mock("../src/lib/kafka", () => ({
  kafkaAdmin: {},
  kafkaCredentials: { brokers: ["dummy"] },
  kafkaSettings: {},
  topicName: (id: string, priority: number) => `in.id.${id}.m.profiles.t.${priority}`,
}));
// not used on this path (only by the first instance); the real module connects to Postgres when it is loaded
vi.mock("../src/lib/db", () => ({ db: {} }));
vi.mock("../src/lib/mongodb", () => ({
  mongodb: { waitInit: async () => ({}) },
}));
vi.mock("../src/lib/profiles-functions", async importOriginal => ({
  ...(await importOriginal<typeof import("../src/lib/profiles-functions")>()),
  pbEnsureMongoCollection: async () => {},
}));
vi.mock("../src/lib/repositories", () => ({
  workspacesStore: {
    getCurrent: () => ({
      getObject: () => ({ profileBuilders: [{ id: "pb1", functionsServer: { deploymentId: "dep1" } }] }),
    }),
  },
}));

describe("functions server entries replayed by the profile builder", () => {
  let server: http.Server;
  let reply: any;
  const requests: string[] = [];
  const envKeys = ["FUNCTIONS_SERVER_URL_TEMPLATE", "FUNCTIONS_SERVER_PRIVATE_KEY", "INSTANCE_INDEX"] as const;
  const original = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.FUNCTIONS_SERVER_URL_TEMPLATE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.FUNCTIONS_SERVER_PRIVATE_KEY = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    // not the first instance: no full rebuilder and no queue size reporter, which need Kafka and Postgres
    process.env.INSTANCE_INDEX = "1";
    resetServerEnvCache();
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const k of envKeys) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
    resetServerEnvCache();
  });

  it("reduces an http-request entry in the old shape before it is stored", async () => {
    // what a functions server on a version before JITSU-416 sends
    reply = {
      logs: [
        {
          level: "info",
          functionId: "fn1",
          functionType: "profile",
          timestamp: new Date().toISOString(),
          message: {
            type: "http-request",
            functionId: "fn1",
            functionType: "profile",
            url: `https://api.example.com/v1/${MARKER}?api_key=${MARKER}`,
            method: "POST",
            body: JSON.stringify({ password: MARKER }),
            headers: { "X-Api-Key": MARKER },
            event: { email: MARKER },
            status: 401,
            statusText: MARKER,
            response: { error: MARKER },
            elapsedMs: 7,
          },
        },
        { level: "info", functionId: "fn1", functionType: "profile", message: "plain log line", args: [] },
      ],
    };
    const stored: any[] = [];
    const eventsLogger = {
      log: (connectionId: string, level: string, message: any, opts: any) =>
        stored.push({ connectionId, level, message, opts }),
      close() {},
      deadLetter() {},
    };
    const { profileBuilder } = await import("../src/lib/builder");
    const runner = await profileBuilder(
      "ws1",
      {
        id: "pb1",
        version: 1,
        workspaceId: "ws1",
        intermediateStorageCredentials: {},
        connectionOptions: {},
        functions: [],
      } as any,
      eventsLogger as any
    );
    try {
      expect(mocks.profileTask).toBeTypeOf("function");
      await mocks.profileTask!("user1", 0)();
    } finally {
      await runner.close();
    }

    // the functions server was really called
    expect(requests).toEqual(["POST /profile/pb1"]);
    expect(stored).toEqual([
      {
        connectionId: "pb1",
        level: "info",
        message: {
          type: "http-request",
          functionId: "fn1",
          functionType: "profile",
          host: "api.example.com",
          method: "POST",
          status: 401,
          elapsedMs: 7,
        },
        opts: { workspaceId: "ws1" },
      },
      // other entries are replayed as before
      {
        connectionId: "pb1",
        level: "info",
        message: {
          type: "log-info",
          functionId: "fn1",
          functionType: "profile",
          message: { text: "plain log line", args: [] },
        },
        opts: { workspaceId: "ws1" },
      },
    ]);
    expect(JSON.stringify(stored)).not.toContain(MARKER);
  });
});
