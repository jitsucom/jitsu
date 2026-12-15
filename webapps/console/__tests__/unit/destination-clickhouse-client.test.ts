import { afterEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import { createClient } from "@clickhouse/client";
import { isBlockedAddressError } from "@jitsu/core-functions-lib";
import { clickhouseClientOptions } from "../../lib/server/destination-clickhouse-client";

const cred = (extra: Record<string, any>) =>
  ({ protocol: "https", username: "default", password: "p", database: "db", ...extra } as any);
const guard = { allowedHosts: [] };

const agents: http.Agent[] = [];
afterEach(() => agents.splice(0).forEach(agent => agent.destroy()));
function options(...args: Parameters<typeof clickhouseClientOptions>) {
  const result = clickhouseClientOptions(...args);
  if (result.http_agent) agents.push(result.http_agent);
  return result;
}

describe("clickhouseClientOptions", () => {
  it("builds an https URL from host[:port] and the protocol defaults", () => {
    expect(options(cred({ hosts: ["ch.example.com"], protocol: "http" })).url).toBe("https://ch.example.com:8123/");
    expect(options(cred({ hosts: ["ch.example.com"] })).url).toBe("https://ch.example.com:8443/");
    expect(options(cred({ hosts: ["ch.example.com:443"] })).url).toBe("https://ch.example.com:443/");
    // a native-protocol port is of no use to the HTTPS interface
    expect(options(cred({ hosts: ["ch.example.com:9440"], protocol: "clickhouse-secure" })).url).toBe(
      "https://ch.example.com:8443/"
    );
  });

  it.each(["10.0.0.1/foo#", "internal:8123/path?x=", "user:pw@internal", ""])("refuses the host %j", host => {
    expect(() => options(cred({ hosts: [host] }))).toThrow("Expected host[:port]");
  });

  it("refuses an empty host list", () => {
    expect(() => options(cred({ hosts: [] }))).toThrow("Expected host[:port]");
  });

  it("has no guard unless one is configured", () => {
    expect(options(cred({ hosts: ["10.0.0.1"] })).http_agent).toBeUndefined();
  });

  it("refuses a non-public IP literal when the guard is on", () => {
    expect(() => options(cred({ hosts: ["10.0.0.1:8443"] }), { guard })).toThrow("not a public address");
    expect(() => options(cred({ hosts: ["[::1]"] }), { guard })).toThrow("not a public address");
    expect(() => options(cred({ hosts: ["169.254.169.254"] }), { guard })).toThrow("not a public address");
  });

  it.each(["2130706433", "127.1", "0x7f000001", "0177.0.0.1", "１２７.０.０.１"])(
    "refuses %s, which a URL reads as a loopback address",
    host => {
      expect(() => options(cred({ hosts: [host] }), { guard })).toThrow("not a public address");
    }
  );

  it("lets a whitelisted literal and a provisioned warehouse through", () => {
    expect(options(cred({ hosts: ["10.0.0.1"] }), { guard: { allowedHosts: ["10.0.0.1"] } }).http_agent).toBeDefined();
    expect(options(cred({ hosts: ["10.0.0.1"] }), { guard, provisioned: true }).http_agent).toBeUndefined();
  });

  it("does not connect to a hostname that resolves to a non-public address", async () => {
    const client = createClient(
      options(cred({ hosts: ["rebinding.example"] }), {
        guard: { resolve: async () => [{ address: "127.0.0.1", family: 4 }] },
      })
    );
    const error = await client.query({ query: "SELECT 1" }).catch(e => e);
    expect(isBlockedAddressError(error)).toBe(true);
    await client.close();
  });
});
