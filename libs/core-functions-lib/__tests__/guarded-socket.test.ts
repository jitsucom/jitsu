import { afterEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import { AddressInfo, createServer as createTcpServer, Server, Socket } from "node:net";
import {
  createGuardedHttpAgent,
  createGuardedSocket,
  localGuardFromEnv,
  warehouseGuardFromEnv,
  parseHostPort,
} from "../src/functions/lib/guarded-socket";
import { isBlockedLiteralHost } from "../src/functions/lib/guarded-agent";

const servers: (http.Server | Server)[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))));
});

/** TCP server on loopback that records whether anything connected. */
async function listenTcp(): Promise<{ port: number; connected: () => boolean }> {
  let connected = false;
  const server = createTcpServer(socket => {
    connected = true;
    // the client hangs up as soon as it is connected: a reset here is not a failure
    socket.on("error", () => {});
    socket.end("hello");
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, connected: () => connected };
}

/** Outcome of `socket.connect(port, host)`, the call pg makes on the stream it is given. */
function connectResult(socket: Socket, port: any, host: any): Promise<string> {
  return new Promise(resolve => {
    socket.once("error", (e: any) => resolve(e.code ?? e.message));
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    (socket.connect as any)(port, host);
  });
}

describe("localGuardFromEnv", () => {
  it("is off unless FETCH_FORBID_LOCAL is set", () => {
    expect(localGuardFromEnv({})).toBeUndefined();
    expect(localGuardFromEnv({ FETCH_FORBID_LOCAL: "false", FETCH_LOCAL_WHITELIST: "a" })).toBeUndefined();
  });

  it("carries the whitelist when the guard is on", () => {
    expect(localGuardFromEnv({ FETCH_FORBID_LOCAL: "true", FETCH_LOCAL_WHITELIST: "A.internal,[::1]" })).toEqual({
      allowedHosts: ["a.internal", "::1"],
    });
    expect(localGuardFromEnv({ FETCH_FORBID_LOCAL: "1" })).toEqual({ allowedHosts: [] });
  });
});

describe("warehouseGuardFromEnv", () => {
  it("is off unless FETCH_FORBID_LOCAL is set", () => {
    expect(warehouseGuardFromEnv({ WAREHOUSE_LOCAL_WHITELIST: "a" })).toBeUndefined();
  });

  it("adds the warehouse hosts to the whitelist, and leaves the guard of fetch as it is", () => {
    const env = {
      FETCH_FORBID_LOCAL: "true",
      FETCH_LOCAL_WHITELIST: "a.internal",
      WAREHOUSE_LOCAL_WHITELIST: "CH.internal,10.0.0.5",
    };
    expect(warehouseGuardFromEnv(env)).toEqual({ allowedHosts: ["a.internal", "ch.internal", "10.0.0.5"] });
    expect(localGuardFromEnv(env)).toEqual({ allowedHosts: ["a.internal"] });
    expect(warehouseGuardFromEnv({ FETCH_FORBID_LOCAL: "true" })).toEqual({ allowedHosts: [] });
  });
});

describe("an IPv6 address in the whitelist", () => {
  it.each(["fd00:0:0:0:0:0:0:20", "[fd00::20]", "FD00:0000::0020"])(
    "%s allows every spelling of the address",
    entry => {
      const guard = warehouseGuardFromEnv({ FETCH_FORBID_LOCAL: "true", WAREHOUSE_LOCAL_WHITELIST: entry })!;
      expect(isBlockedLiteralHost("fd00::20", guard)).toBe(false);
      expect(isBlockedLiteralHost("[fd00:0:0:0:0:0:0:20]", guard)).toBe(false);
      expect(isBlockedLiteralHost("fd00::21", guard)).toBe(true);
    }
  );

  it("still refuses a mapped loopback address written in full", () => {
    expect(isBlockedLiteralHost("0:0:0:0:0:ffff:7f00:1", { allowedHosts: [] })).toBe(true);
  });
});

describe("parseHostPort", () => {
  it("accepts host and host:port", () => {
    expect(parseHostPort("ch.example.com")).toEqual({ host: "ch.example.com", port: undefined });
    expect(parseHostPort(" ch.example.com:8443 ")).toEqual({ host: "ch.example.com", port: 8443 });
    expect(parseHostPort("ch.example.com:443/")).toEqual({ host: "ch.example.com", port: 443 });
    expect(parseHostPort("10.0.0.1:8123")).toEqual({ host: "10.0.0.1", port: 8123 });
    expect(parseHostPort("[2001:db8::1]:8443")).toEqual({ host: "[2001:db8::1]", port: 8443 });
  });

  it("keeps an internationalised hostname for the URL parser to convert", () => {
    const { host, port } = parseHostPort("münchen.example:8443");
    expect({ host, port }).toEqual({ host: "münchen.example", port: 8443 });
    expect(new URL(`https://${host}:${port}/`).hostname).toBe("xn--mnchen-3ya.example");
  });

  it.each([
    "10.0.0.1/foo#",
    "host/path",
    "host:8443/path",
    "host?x=1",
    "host#frag",
    "user:pass@host",
    "user@host:8443",
    "https://host",
    "host:port",
    "host:0",
    "host:70000",
    "host name",
    "host\\evil",
    "",
  ])("refuses %j", value => {
    expect(() => parseHostPort(value)).toThrow("Expected host[:port]");
  });
});

describe("isBlockedLiteralHost", () => {
  it("blocks non-public IP literals only", () => {
    expect(isBlockedLiteralHost("127.0.0.1")).toBe(true);
    expect(isBlockedLiteralHost("[::1]")).toBe(true);
    expect(isBlockedLiteralHost("169.254.169.254")).toBe(true);
    expect(isBlockedLiteralHost("8.8.8.8")).toBe(false);
    // a hostname is judged when it is resolved, not here
    expect(isBlockedLiteralHost("localhost")).toBe(false);
  });

  it("lets a whitelisted literal through", () => {
    expect(isBlockedLiteralHost("10.1.2.3", { allowedHosts: ["10.1.2.3"] })).toBe(false);
  });
});

describe("createGuardedSocket", () => {
  it("refuses an IP literal that is not public", async () => {
    const server = await listenTcp();
    expect(await connectResult(createGuardedSocket(), server.port, "127.0.0.1")).toBe("EBLOCKED");
    expect(server.connected()).toBe(false);
  });

  it("refuses a hostname that resolves to a non-public address", async () => {
    const server = await listenTcp();
    const socket = createGuardedSocket({ resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
    expect(await connectResult(socket, server.port, "rebinding.example")).toBe("EBLOCKED");
    expect(server.connected()).toBe(false);
  });

  it("refuses a unix socket path", async () => {
    expect(await connectResult(createGuardedSocket(), "/var/run/postgresql/.s.PGSQL.5432", undefined)).toBe("EBLOCKED");
  });

  it("connects to a whitelisted host", async () => {
    const server = await listenTcp();
    const socket = createGuardedSocket({
      allowedHosts: ["db.internal"],
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    expect(await connectResult(socket, server.port, "db.internal")).toBe("connected");
  });
});

describe("createGuardedHttpAgent", () => {
  function get(url: string, agent: http.Agent): Promise<string> {
    return new Promise(resolve => {
      const req = http.get(url, { agent }, res => {
        let body = "";
        res.on("data", chunk => (body += chunk));
        res.on("end", () => resolve(body));
      });
      req.on("error", (e: any) => resolve(e.code ?? e.message));
    });
  }

  async function listenHttp(): Promise<{ port: number; hit: () => boolean }> {
    let hit = false;
    const server = http.createServer((_, res) => ((hit = true), res.end("secret")));
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, hit: () => hit };
  }

  it("refuses a hostname that resolves to a non-public address", async () => {
    const server = await listenHttp();
    const agent = createGuardedHttpAgent(false, { resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
    expect(await get(`http://rebinding.example:${server.port}/`, agent)).toBe("EBLOCKED");
    expect(server.hit()).toBe(false);
    agent.destroy();
  });

  // The URL parser turns every one of these into 127.0.0.1, which never reaches a lookup
  it.each(["127.0.0.1", "2130706433", "127.1", "0x7f000001", "0177.0.0.1", "[::ffff:127.0.0.1]"])(
    "refuses the non-public address %s",
    async host => {
      const server = await listenHttp();
      const agent = createGuardedHttpAgent(false, {});
      expect(await get(`http://${host}:${server.port}/`, agent)).toBe("EBLOCKED");
      expect(server.hit()).toBe(false);
      agent.destroy();
    }
  );

  it("connects to a whitelisted address", async () => {
    const server = await listenHttp();
    const agent = createGuardedHttpAgent(false, { allowedHosts: ["127.0.0.1"] });
    expect(await get(`http://127.0.0.1:${server.port}/`, agent)).toBe("secret");
    agent.destroy();
  });

  it("connects to a whitelisted host", async () => {
    const server = await listenHttp();
    const agent = createGuardedHttpAgent(false, {
      allowedHosts: ["ch.internal"],
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    expect(await get(`http://ch.internal:${server.port}/`, agent)).toBe("secret");
    agent.destroy();
  });
});
