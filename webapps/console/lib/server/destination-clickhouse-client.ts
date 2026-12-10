import {
  createGuardedHttpAgent,
  GuardedAgentOptions,
  isBlockedLiteralHost,
  parseHostPort,
} from "@jitsu/core-functions-lib";
import type { ClickhouseCredentials } from "../schema/destinations";

/**
 * Options of the ClickHouse client for a workspace's destination. The host has to be a plain `host[:port]`; with
 * FETCH_FORBID_LOCAL it also has to be public or in FETCH_LOCAL_WHITELIST, unless Jitsu provisioned the warehouse
 * (the server sets that flag, the API refuses it on create and update).
 */
export function clickhouseClientOptions(
  cred: ClickhouseCredentials,
  opts: { provisioned?: boolean; guard?: GuardedAgentOptions } = {}
) {
  const { host, port } = parseHostPort(cred.hosts[0] ?? "");
  const guard = opts.provisioned === true ? undefined : opts.guard;
  if (guard && isBlockedLiteralHost(host, guard)) {
    throw new Error(`ClickHouse host ${host} is not a public address`);
  }
  return {
    url: `https://${host}:${
      cred.protocol === "http" ? port ?? 8123 : cred.protocol === "https" ? port ?? 8443 : 8443
    }/`,
    database: cred.database,
    username: cred.username,
    password: cred.password,
    // The client destroys the agent it is given when it is closed, so every client gets its own
    ...(guard ? { http_agent: createGuardedHttpAgent(true, guard, { keepAlive: false }) } : {}),
  };
}
