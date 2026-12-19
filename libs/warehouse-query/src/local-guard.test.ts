import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddressInfo, createServer, Server } from "node:net";
import { createWarehouseReader } from "./index";

const servers: Server[] = [];
// The whitelists of the shell that runs the tests must not let the loopback servers through
beforeEach(() => {
  vi.stubEnv("FETCH_LOCAL_WHITELIST", "");
  vi.stubEnv("WAREHOUSE_LOCAL_WHITELIST", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))));
});

/** Loopback TCP server that records whether anything connected, and hangs up at once. */
async function listen(): Promise<{ port: number; connected: () => boolean }> {
  let connected = false;
  const server = createServer(socket => {
    connected = true;
    socket.on("error", () => {});
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, connected: () => connected };
}

const sql = { username: "u", password: "p", database: "d" };
const configs: Record<string, (host: string, port: number) => Record<string, any>> = {
  postgres: (host, port) => ({ destinationType: "postgres", ...sql, host, port, sslMode: "disable" }),
  redshift: (host, port) => ({ destinationType: "redshift", ...sql, host, port }),
  mysql: (host, port) => ({ destinationType: "mysql", ...sql, host, port, parameters: { tls: "false" } }),
  clickhouse: (host, port) => ({ destinationType: "clickhouse", ...sql, protocol: "http", hosts: [`${host}:${port}`] }),
};

async function preview(config: Record<string, any>): Promise<unknown> {
  const reader = createWarehouseReader(config);
  try {
    return await reader.preview("SELECT 1 AS x", AbortSignal.timeout(10_000));
  } finally {
    await reader.close();
  }
}

describe.each(Object.keys(configs))("%s reader and the local-address guard", type => {
  it("refuses a non-public IP literal before connecting", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "true");
    const server = await listen();
    // coded like a refusal on connect, which is how callers tell it from an invalid configuration
    expect(() => createWarehouseReader(configs[type]("127.0.0.1", server.port))).toThrow(
      expect.objectContaining({ message: "Warehouse host is not a public address", code: "EBLOCKED" })
    );
    expect(server.connected()).toBe(false);
  });

  it("refuses a hostname that resolves to a non-public address", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "true");
    const server = await listen();
    const error: any = await preview(configs[type]("localhost", server.port)).catch(e => e);
    expect(error?.cause?.code ?? error?.code).toBe("EBLOCKED");
    expect(server.connected()).toBe(false);
  });

  it("connects to a whitelisted host", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "true");
    vi.stubEnv("FETCH_LOCAL_WHITELIST", "localhost");
    const server = await listen();
    await preview(configs[type]("localhost", server.port)).catch(() => {});
    expect(server.connected()).toBe(true);
  });

  it("connects to a host approved for warehouses only", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "true");
    vi.stubEnv("WAREHOUSE_LOCAL_WHITELIST", "localhost");
    const server = await listen();
    await preview(configs[type]("localhost", server.port)).catch(() => {});
    expect(server.connected()).toBe(true);
  });

  it("connects anywhere while the guard is off", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "");
    const server = await listen();
    await preview(configs[type]("127.0.0.1", server.port)).catch(() => {});
    expect(server.connected()).toBe(true);
  });
});

describe("provisioned ClickHouse and the local-address guard", () => {
  it("is not held to the guard: its host is set by the server", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "true");
    const server = await listen();
    const config = { ...configs.clickhouse("127.0.0.1", server.port), provisioned: true };
    await preview(config).catch(() => {});
    expect(server.connected()).toBe(true);
  });

  it("is exempt only for the boolean the server stores", async () => {
    vi.stubEnv("FETCH_FORBID_LOCAL", "true");
    const server = await listen();
    const config = { ...configs.clickhouse("127.0.0.1", server.port), provisioned: "true" };
    // refused outright; either way it never reaches the host
    expect(() => createWarehouseReader(config)).toThrow();
    expect(server.connected()).toBe(false);
  });
});
