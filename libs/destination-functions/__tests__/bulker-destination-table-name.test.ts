import http from "node:http";
import { AddressInfo } from "node:net";
import BulkerDestination, { BulkerDestinationConfig } from "../src/functions/bulker-destination";
import { FullContext } from "@jitsu/protocols/functions";
import { AnalyticsServerEvent } from "@jitsu/protocols/analytics";

let server: http.Server;
let endpoint: string;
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
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  received = [];
});

function ctx(dataLayout: BulkerDestinationConfig["dataLayout"]): FullContext<BulkerDestinationConfig> {
  return {
    props: { bulkerEndpoint: endpoint, destinationId: "dest1", authToken: "token", dataLayout },
    workspace: { id: "ws" },
    source: { id: "src" },
    destination: { id: "dst" },
    connection: { id: "conn" },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as any;
}

test("track event name is URL-encoded in the tableName query parameter", async () => {
  const eventName = "Order Completed & Paid #2 50%";
  const event = {
    type: "track",
    event: eventName,
    messageId: "m1",
    timestamp: new Date().toISOString(),
    properties: {},
    context: {},
  } as unknown as AnalyticsServerEvent;

  await BulkerDestination(event, ctx("segment"));

  expect(received.map(u => u.pathname)).toEqual(["/post/dest1", "/post/dest1"]);
  expect(received.map(u => u.searchParams.get("tableName"))).toEqual(["tracks", eventName]);
});
