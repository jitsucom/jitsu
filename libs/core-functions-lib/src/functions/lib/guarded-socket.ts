import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import {
  blockedAddressError,
  createGuardedLookup,
  GuardedAgentOptions,
  isBlockedLiteralHost,
  normalizeHostname,
} from "./guarded-agent";
import { isForbidLocalEnabled, parseLocalWhitelist } from "./guarded-fetch";

/**
 * The guard for hosts that a user chose, as the environment configures it: undefined when FETCH_FORBID_LOCAL is off,
 * otherwise the options for the guarded clients, with FETCH_LOCAL_WHITELIST as the hosts that may stay local.
 */
export function localGuardFromEnv(
  env: Record<string, string | undefined> = process.env
): GuardedAgentOptions | undefined {
  return isForbidLocalEnabled(env.FETCH_FORBID_LOCAL)
    ? { allowedHosts: parseLocalWhitelist(env.FETCH_LOCAL_WHITELIST) }
    : undefined;
}

/**
 * The guard for a warehouse host that a user chose. It is on and off with FETCH_FORBID_LOCAL like every other guard;
 * WAREHOUSE_LOCAL_WHITELIST adds hosts that only warehouse connections may reach, so that a private warehouse can be
 * approved without opening it to the fetch of user functions (which reads FETCH_LOCAL_WHITELIST alone).
 */
export function warehouseGuardFromEnv(
  env: Record<string, string | undefined> = process.env
): GuardedAgentOptions | undefined {
  const guard = localGuardFromEnv(env);
  return guard && { allowedHosts: [...guard.allowedHosts!, ...parseLocalWhitelist(env.WAREHOUSE_LOCAL_WHITELIST)] };
}

/**
 * A `host[:port]` setting, as the warehouse forms document it. Anything else a URL could carry (scheme, userinfo, path,
 * query, fragment) is refused: glued into a URL it would change where, and as whom, the client connects. Letters of
 * any script are kept, so an internationalised name still reaches the URL parser, which turns it into its ASCII form.
 */
export function parseHostPort(value: string): { host: string; port?: number } {
  const match = value
    .trim()
    .replace(/\/+$/, "")
    .match(/^(\[[0-9a-fA-F:.]+\]|[\p{L}\p{M}\p{Nd}._-]+)(?::(\d{1,5}))?$/u);
  const port = match?.[2] === undefined ? undefined : Number(match[2]);
  if (!match || (port !== undefined && (port < 1 || port > 65535))) {
    throw new Error("Expected host[:port]");
  }
  return { host: match[1], port };
}

/**
 * TCP socket for clients that take a socket factory (pg and mysql2 `stream`). The caller's `connect(port, host)` is
 * turned into one that resolves through the guarded lookup, and a blocked IP literal or a unix socket path fails
 * the connection with EBLOCKED.
 */
export function createGuardedSocket(options: GuardedAgentOptions = {}): net.Socket {
  const socket = new net.Socket();
  const connect = socket.connect.bind(socket) as (options: net.TcpSocketConnectOpts) => net.Socket;
  const lookup = createGuardedLookup(options);
  socket.connect = ((port: unknown, host: unknown) => {
    if (typeof port !== "number" || typeof host !== "string" || isBlockedLiteralHost(host, options)) {
      // Fail the way a refused connection does: asynchronously, through the socket's error event
      process.nextTick(() => socket.destroy(blockedAddressError()));
      return socket;
    }
    return connect({ port, host: normalizeHostname(host), lookup: lookup as net.LookupFunction });
  }) as typeof socket.connect;
  return socket;
}

/**
 * node:http(s) Agent whose connections are held to the guard, for clients built on node:http (the ClickHouse node
 * client's `http_agent`). A hostname resolves through the guarded lookup; an IP literal never reaches a lookup, so it
 * is checked when the connection is created, on the host the request really uses: the URL parser has already turned
 * forms like `2130706433` or `127.1` into the address they mean. node:http does not follow redirects, so the one host
 * the client is given is the one that is connected to.
 */
export function createGuardedHttpAgent(
  secure: boolean,
  options: GuardedAgentOptions = {},
  agentOptions: http.AgentOptions = {}
): http.Agent | https.Agent {
  const all = { keepAlive: true, ...agentOptions, lookup: createGuardedLookup(options) as net.LookupFunction };
  const agent: any = secure ? new https.Agent(all) : new http.Agent(all);
  const createConnection = agent.createConnection.bind(agent);
  agent.createConnection = (connectOptions: any, callback: any) => {
    const host = connectOptions?.host ?? connectOptions?.hostname;
    if (typeof host !== "string" || connectOptions?.socketPath || isBlockedLiteralHost(host, options)) {
      const socket = new net.Socket();
      process.nextTick(() => socket.destroy(blockedAddressError()));
      return socket;
    }
    return createConnection(connectOptions, callback);
  };
  return agent;
}
