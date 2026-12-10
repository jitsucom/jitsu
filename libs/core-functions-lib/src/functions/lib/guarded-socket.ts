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
 * A `host[:port]` setting, as the warehouse forms document it. Anything else a URL could carry (scheme, userinfo, path,
 * query, fragment) is refused: glued into a URL it would change where, and as whom, the client connects.
 */
export function parseHostPort(value: string): { host: string; port?: number } {
  const match = value
    .trim()
    .replace(/\/+$/, "")
    .match(/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/);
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
 * node:http(s) Agent whose connections resolve through the guarded lookup, for clients built on node:http (the
 * ClickHouse node client's `http_agent`). node:http does not follow redirects, so the one host the client is given
 * is the one that is connected to; an IP-literal host skips the lookup and has to be checked by the caller with
 * isBlockedLiteralHost before the client is created.
 */
export function createGuardedHttpAgent(
  secure: boolean,
  options: GuardedAgentOptions = {},
  agentOptions: http.AgentOptions = {}
): http.Agent | https.Agent {
  const all = { keepAlive: true, ...agentOptions, lookup: createGuardedLookup(options) as net.LookupFunction };
  return secure ? new https.Agent(all) : new http.Agent(all);
}
