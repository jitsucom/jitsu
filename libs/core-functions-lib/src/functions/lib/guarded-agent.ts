import * as dns from "node:dns";
import * as net from "node:net";
import { Agent, buildConnector } from "undici";
import { isBlockedAddress } from "./public-address";

type Resolved = { address: string; family: number };

/**
 * Host as it is compared against FETCH_LOCAL_WHITELIST: lowercase, without the brackets of an IPv6 literal (the URL
 * parser keeps them in `hostname`, the socket layer does not), so `[::1]` and `::1` are the same entry. An IPv6
 * literal is brought to the form the URL parser writes, so `fd00:0:0:0:0:0:0:20` and `fd00::20` are the same too.
 */
export function normalizeHostname(host: string): string {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!net.isIPv6(normalized)) {
    return normalized;
  }
  try {
    return new URL(`http://[${normalized}]`).hostname.slice(1, -1);
  } catch {
    // e.g. a zone id, which a URL does not take
    return normalized;
  }
}

export interface GuardedAgentOptions {
  /** Hostnames (lowercase) that may resolve to local addresses, e.g. FETCH_LOCAL_WHITELIST. */
  allowedHosts?: string[];
  /** Hostname resolution; replaceable in tests. */
  resolve?: (hostname: string) => Promise<Resolved[]>;
  /** Address classification; replaceable in tests. */
  isBlocked?: (address: string) => boolean;
}

/**
 * How long an idle connection is kept. undici's default is 4 s: a host that is called less often than that cost a new
 * TCP and TLS handshake and a DNS lookup on every request, where the pool this replaces on the function servers (Deno's,
 * with `poolIdleTimeout: false`) kept the connection. A keep-alive hint from the server still overrides this value, up
 * to the maximum.
 */
const KEEP_ALIVE_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_MAX_TIMEOUT_MS = 600_000;

/** Error raised when a connection to a non-public address is refused; see isBlockedAddressError. */
export function blockedAddressError(): Error {
  return Object.assign(new Error("blocked address"), { code: "EBLOCKED" });
}

/** True for an IP-literal host that the guard refuses. Hostnames are checked when they are resolved (guarded lookup). */
export function isBlockedLiteralHost(host: string, options: GuardedAgentOptions = {}): boolean {
  const normalized = normalizeHostname(host);
  const allowed = (options.allowedHosts ?? []).map(normalizeHostname);
  return !!net.isIP(normalized) && !allowed.includes(normalized) && (options.isBlocked ?? isBlockedAddress)(normalized);
}

/**
 * Replacement for dns.lookup that fails with EBLOCKED when the name resolves to a non-public address. It is given to
 * whatever opens the socket (undici connector, net.connect, http.Agent), so the check runs on the answer that the
 * connection actually uses. IP-literal hosts never reach a lookup: check those with isBlockedLiteralHost.
 */
export function createGuardedLookup(options: GuardedAgentOptions = {}) {
  const allowed = new Set((options.allowedHosts ?? []).map(normalizeHostname));
  const resolve =
    options.resolve ??
    (async (hostname: string) => (await dns.promises.lookup(hostname, { all: true, verbatim: true })) as Resolved[]);
  const isBlocked = options.isBlocked ?? isBlockedAddress;

  return (hostname: string, lookupOptions: dns.LookupOptions, callback: (...args: any[]) => void) => {
    resolve(hostname).then(
      addresses => {
        let list = addresses;
        if (lookupOptions?.family === 4 || lookupOptions?.family === 6) {
          list = list.filter(a => a.family === lookupOptions.family);
        }
        if (!list.length) {
          return callback(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
        }
        // One non-public answer blocks the host: a name that resolves to both is not a safe destination
        if (!allowed.has(normalizeHostname(hostname)) && addresses.some(a => isBlocked(a.address))) {
          return callback(blockedAddressError());
        }
        if (lookupOptions?.all) {
          callback(null, list);
        } else {
          callback(null, list[0].address, list[0].family);
        }
      },
      error => callback(error)
    );
  };
}

/**
 * undici Agent that refuses to connect to non-public addresses. The check runs when a connection is opened, on the
 * address that is actually used, so it covers what a resolve-then-fetch pre-check cannot: a DNS answer that changes
 * between the check and the connection (rebinding), and every hop of a redirect chain. IP-literal hosts never reach
 * `lookup`, so they are checked in the connector.
 */
export function createGuardedAgent(options: GuardedAgentOptions = {}): Agent {
  const connector = buildConnector({ lookup: createGuardedLookup(options) as any });
  return new Agent({
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: KEEP_ALIVE_MAX_TIMEOUT_MS,
    connect: (connectOptions, callback) => {
      if (isBlockedLiteralHost(connectOptions.hostname, options)) {
        callback(blockedAddressError(), null);
        return;
      }
      return connector(connectOptions, callback);
    },
  });
}
