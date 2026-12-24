import http from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { AnalyticsServerEvent } from "@jitsu/protocols/analytics";

let server: http.Server;
let received: URL[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    received.push(new URL(req.url!, "http://localhost"));
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  // BULKER_URL is read at module load, so set it before importing the destination.
  vi.stubEnv("BULKER_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.resetModules();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  received = [];
});

test("batch mode: event name is URL-encoded in the tableName query parameter", async () => {
  const { default: WebhookDestination } = await import("../src/functions/webhook-destination");
  const eventName = "Order Completed & Paid #2 50%";
  const event = { type: "track", event: eventName, messageId: "m1" } as unknown as AnalyticsServerEvent;

  await WebhookDestination(event, {
    props: { url: "http://webhook.test.local/hook", method: "POST" },
    connectionOptions: { mode: "batch" },
    workspace: { id: "ws" },
    source: { id: "src" },
    destination: { id: "dst" },
    connection: { id: "conn" },
    fetch: (url: string, init: any) => fetch(url, init),
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as any);

  expect(received.map(u => u.pathname)).toEqual(["/post/conn"]);
  expect(received[0].searchParams.get("tableName")).toBe(eventName);
  expect(received[0].searchParams.get("modeOverride")).toBe("batch");
});
