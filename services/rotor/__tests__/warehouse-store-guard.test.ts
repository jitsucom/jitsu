import { afterEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { createClient } from "@clickhouse/client-web";
import { createGuardedFetch, isBlockedAddressError } from "@jitsu/core-functions-lib";
import { clickhouseClientOptions } from "../src/lib/warehouse-store";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))));
});

async function listen(): Promise<{ port: number; hit: () => boolean }> {
  let hit = false;
  const server = http.createServer((_, res) => ((hit = true), res.end('{"data":[]}')));
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, hit: () => hit };
}

const cred = (extra: Record<string, any>) => ({ username: "default", password: "p", database: "db", ...extra });

describe("clickhouseClientOptions", () => {
  it("builds the URL from host[:port] and the protocol defaults", () => {
    expect(clickhouseClientOptions(cred({ hosts: ["ch.example.com"], protocol: "http" })).url).toBe(
      "http://ch.example.com:8123/"
    );
    expect(clickhouseClientOptions(cred({ hosts: ["ch.example.com"], protocol: "https" })).url).toBe(
      "https://ch.example.com:8443/"
    );
    expect(clickhouseClientOptions(cred({ hosts: ["ch.example.com:9440"], protocol: "clickhouse-secure" })).url).toBe(
      "https://ch.example.com:9440/"
    );
    expect(clickhouseClientOptions(cred({ hosts: ["ch.example.com:443"] })).url).toBe("https://ch.example.com:443/");
  });

  it.each(["10.0.0.1/foo#", "internal:8123/path?x=", "user:pw@internal", ""])("refuses the host %j", host => {
    expect(() => clickhouseClientOptions(cred({ hosts: [host], protocol: "http" }))).toThrow("Expected host[:port]");
  });

  it("refuses a missing host list", () => {
    expect(() => clickhouseClientOptions(cred({}))).toThrow("Expected host[:port]");
  });

  it("uses the guarded fetch for a customer host and not for a provisioned one", () => {
    const guarded = () => {};
    expect(clickhouseClientOptions(cred({ hosts: ["h"] }), guarded).fetch).toBe(guarded);
    expect(clickhouseClientOptions(cred({ hosts: ["h"], provisioned: true }), guarded).fetch).toBeUndefined();
    // only the server-set boolean exempts a host
    expect(clickhouseClientOptions(cred({ hosts: ["h"], provisioned: "true" }), guarded).fetch).toBe(guarded);
    // null, not undefined: undefined selects the guard of the environment the tests run in
    expect(clickhouseClientOptions(cred({ hosts: ["h"] }), null).fetch).toBeUndefined();
  });
});

describe("warehouse ClickHouse client with the guard", () => {
  it("does not connect to a non-public address", async () => {
    const server = await listen();
    const client = createClient(
      clickhouseClientOptions(cred({ hosts: [`127.0.0.1:${server.port}`], protocol: "http" }), createGuardedFetch())
    );
    const error = await client.query({ query: "SELECT 1", format: "JSON" }).catch(e => e);
    expect(isBlockedAddressError(error)).toBe(true);
    expect(server.hit()).toBe(false);
    await client.close();
  });

  it("reaches a whitelisted host", async () => {
    const server = await listen();
    const client = createClient(
      clickhouseClientOptions(
        cred({ hosts: [`127.0.0.1:${server.port}`], protocol: "http" }),
        createGuardedFetch({ allowedHosts: ["127.0.0.1"] })
      )
    );
    const result = await client.query({ query: "SELECT 1", format: "JSON" });
    expect(await result.json()).toEqual({ data: [] });
    expect(server.hit()).toBe(true);
    await client.close();
  });
});
