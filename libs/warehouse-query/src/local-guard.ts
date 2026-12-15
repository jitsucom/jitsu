import {
  createGuardedSocket,
  type GuardedAgentOptions,
  isBlockedLiteralHost,
  warehouseGuardFromEnv,
} from "@jitsu/core-functions-lib";

/**
 * The address guard for a warehouse host that a customer chose: undefined when FETCH_FORBID_LOCAL is off, and for a
 * warehouse that Jitsu provisioned (the server sets that flag; the API refuses it on create and update). Read when a
 * reader is created, so the readers follow the same switch as every other outbound connection.
 */
export function warehouseHostGuard(config: Record<string, any>): GuardedAgentOptions | undefined {
  return config.provisioned === true ? undefined : warehouseGuardFromEnv();
}

/** Fail before a client is built for an IP-literal host the guard refuses; hostnames are checked on connect. */
export function assertHostAllowed(host: string, guard: GuardedAgentOptions | undefined): void {
  if (guard && isBlockedLiteralHost(host, guard)) {
    // Coded like a refusal on connect, so both are told apart from other errors the same way (isBlockedAddressError)
    throw Object.assign(new Error("Warehouse host is not a public address"), { code: "EBLOCKED" });
  }
}

/** `stream` factory for pg: a socket that refuses non-public addresses, or undefined to keep the driver's own. */
export function guardedStream(guard: GuardedAgentOptions | undefined) {
  return guard ? () => createGuardedSocket(guard) : undefined;
}
