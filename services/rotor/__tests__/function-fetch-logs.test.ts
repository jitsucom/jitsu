import http from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetServerEnvCache } from "../src/serverEnv";

// JITSU-416: what a function's HTTP call leaves in the stored logs (ClickHouse events_log, shown to the customer):
// host, method, status, sizes, elapsed time and an error category. Never the URL, headers, bodies, response or the
// error's text. Covered here: the sandboxed workspace worker, and rotor writing the entries a functions server sends.

const MARKER = "s3cr3t-JITSU416-marker";

describe("functions server entries written by rotor", () => {
  let server: http.Server;
  let reply: any;
  const originalTemplate = process.env.FUNCTIONS_SERVER_URL_TEMPLATE;
  const originalKey = process.env.FUNCTIONS_SERVER_PRIVATE_KEY;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.FUNCTIONS_SERVER_URL_TEMPLATE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.FUNCTIONS_SERVER_PRIVATE_KEY = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    resetServerEnvCache();
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const [k, v] of [
      ["FUNCTIONS_SERVER_URL_TEMPLATE", originalTemplate],
      ["FUNCTIONS_SERVER_PRIVATE_KEY", originalKey],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetServerEnvCache();
  });

  it("reduces an http-request entry in the old shape before it is stored", async () => {
    // what a functions server on a version before JITSU-416 sends
    reply = {
      events: [],
      execLog: [],
      logs: [
        {
          level: "info",
          functionId: "fn1",
          functionType: "udf",
          timestamp: new Date().toISOString(),
          message: {
            type: "http-request",
            functionId: "fn1",
            functionType: "udf",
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
      ],
    };
    const { callFunctionsServer } = await import("../src/lib/functions-server-client");
    const stored: any[] = [];
    const eventsLogger = {
      log: (_con: string, level: string, message: any) => stored.push({ level, message }),
      close() {},
      deadLetter() {},
    };
    const funcCtx = { function: { id: "fn1", type: "udf" }, props: {} };
    const chainCtx: any = { log: { info() {}, warn() {}, debug() {}, error() {} }, metrics: undefined };
    await callFunctionsServer(
      "ws1",
      "con1",
      { messageId: "m1" } as any,
      { workspace: { id: "ws1" } } as any,
      chainCtx,
      funcCtx as any,
      eventsLogger as any
    );
    expect(stored).toEqual([
      {
        level: "info",
        message: {
          type: "http-request",
          functionId: "fn1",
          functionType: "udf",
          host: "api.example.com",
          method: "POST",
          status: 401,
          elapsedMs: 7,
        },
      },
    ]);
    expect(JSON.stringify(stored)).not.toContain(MARKER);
  });
});

describe("the sandboxed workspace worker", () => {
  const posted: any[] = [];
  let fetchReply: (args: any[]) => { result?: any; error?: string };
  let worker: { onmessage: (e: { data: any }) => Promise<void> };

  // The worker script talks to the main process through self.postMessage / self.onmessage. A fake self plays the main
  // process: it answers the worker's fetch requests like rotor does (status, headers, body of the real response).
  beforeAll(async () => {
    const fakeSelf: any = {
      postMessage: (msg: any) => {
        posted.push(msg);
        if (msg.type === "proxyRequest" && msg.method === "fetch") {
          const { result, error } = fetchReply(msg.args);
          queueMicrotask(() =>
            fakeSelf.onmessage({ data: { type: "proxyResponse", callId: msg.callId, result, error } })
          );
        }
      },
    };
    (globalThis as any).self = fakeSelf;
    await import("../src/lib/workspace-worker");
    worker = fakeSelf;
    const udf = `var __udf = { default: async (event, ctx) => {
      await ctx.fetch(event.url, { method: "POST", headers: { "X-Api-Key": "${MARKER}" }, body: event.body });
      return event;
    } };`;
    await worker.onmessage({
      data: {
        type: "init",
        connections: [
          {
            connectionId: "con1",
            connection: { id: "con1" },
            functions: [{ id: "fn1", iifeCode: udf }],
            warehouseEnabled: false,
            functionsClass: "free",
            props: {},
          },
        ],
      },
    });
  });

  afterAll(() => {
    delete (globalThis as any).self;
  });

  async function exec(event: any) {
    const requestId = String(Math.random());
    await worker.onmessage({
      data: { type: "exec", requestId, connectionId: "con1", event, eventContext: {}, fetchTimeoutMs: 1000 },
    });
    return posted.find(m => m.type === "result" && m.requestId === requestId);
  }

  const event = () => ({
    messageId: "m1",
    url: `https://hooks.example.com/services/${MARKER}?token=${MARKER}`,
    body: JSON.stringify({ secret: MARKER }),
  });

  it("logs a call by host, status and sizes only", async () => {
    const responseBody = JSON.stringify({ error: `bad key ${MARKER}` });
    fetchReply = args => {
      // the main process still gets the full request
      expect(args[1]).toContain(MARKER);
      return { result: { status: 403, statusText: MARKER, ok: false, headers: {}, body: responseBody } };
    };
    const result = await exec(event());
    const httpLogs = result.logs.filter((l: any) => l.message?.type === "http-request");
    expect(httpLogs).toHaveLength(1);
    expect(httpLogs[0].message).toEqual({
      type: "http-request",
      functionId: "fn1",
      functionType: expect.any(String),
      host: "hooks.example.com",
      method: "POST",
      status: 403,
      requestBytes: event().body.length,
      responseBytes: responseBody.length,
      elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(result.logs)).not.toContain(MARKER);
  });

  it("logs a failed call as an error category, without the error's text", async () => {
    fetchReply = () => ({ error: `connect ECONNREFUSED https://hooks.example.com/services/${MARKER}` });
    const result = await exec(event());
    const httpLogs = result.logs.filter((l: any) => l.message?.type === "http-request");
    expect(httpLogs).toHaveLength(1);
    expect(httpLogs[0].level).toBe("error");
    expect(httpLogs[0].message).toMatchObject({ host: "hooks.example.com", method: "POST", error: "network" });
    expect(JSON.stringify(result.logs)).not.toContain(MARKER);
  });
});
