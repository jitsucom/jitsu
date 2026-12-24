import {
  createGuardedHttpAgent,
  GuardedAgentOptions,
  isBlockedLiteralHost,
  parseHostPort,
} from "@jitsu/core-functions-lib";
import type { ClickhouseCredentials } from "../schema/destinations";
import { ApiError } from "../shared/errors";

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
  const url = `https://${host}:${
    cred.protocol === "http" ? port ?? 8123 : cred.protocol === "https" ? port ?? 8443 : 8443
  }/`;
  // Checked on the host as the client will parse it: a URL turns `2130706433` or `127.1` into 127.0.0.1
  if (guard && isBlockedLiteralHost(new URL(url).hostname, guard)) {
    // a refusal of what the workspace configured, with the reason: an answer of 400, so that a production server shows it
    // (any other plain error is an unexpected failure there and gets a reference only)
    throw new ApiError(`ClickHouse host ${host} is not a public address`, { status: 400 });
  }
  return {
    url,
    database: cred.database,
    username: cred.username,
    password: cred.password,
    // The client destroys the agent it is given when it is closed, so every client gets its own
    ...(guard ? { http_agent: createGuardedHttpAgent(true, guard, { keepAlive: false }) } : {}),
  };
}
