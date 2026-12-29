import { createClient } from "@clickhouse/client";
import { getClickhouseConfig } from "juava";
import { getServerEnv } from "./serverEnv";

const serverEnv = getServerEnv();
const chConfig = getClickhouseConfig(serverEnv);

function credentials(scope: "MAINTENANCE" | "CUTOFF") {
  const username = serverEnv[`CLICKHOUSE_${scope}_USERNAME`];
  const password = serverEnv[`CLICKHOUSE_${scope}_PASSWORD`];
  if (username === undefined && password === undefined) {
    return { username: chConfig.username, password: chConfig.password };
  }
  if (!username || password === undefined) {
    throw new Error(`Set both CLICKHOUSE_${scope}_USERNAME and CLICKHOUSE_${scope}_PASSWORD`);
  }
  return { username, password };
}

function createConsoleClickHouseClient(requestTimeout: number, auth: Pick<typeof chConfig, "username" | "password">) {
  return createClient({
    url: chConfig.url,
    ...auth,
    database: chConfig.database,
    request_timeout: requestTimeout,
    compression: {
      response: true,
    },
  });
}

export const clickhouse = createConsoleClickHouseClient(180000, {
  username: chConfig.username,
  password: chConfig.password,
});

const maintenanceClients = new Map<number, ReturnType<typeof createConsoleClickHouseClient>>();

export function getMaintenanceClient(timeout = 180000) {
  const existing = maintenanceClients.get(timeout);
  if (existing) return existing;
  const client = createConsoleClickHouseClient(timeout, credentials("MAINTENANCE"));
  maintenanceClients.set(timeout, client);
  return client;
}

// Never embed the maintenance login into dictionary DDL.
export function cutoffCredentials() {
  return credentials("CUTOFF");
}

export function dateToClickhouse(date: Date): string {
  return date.toISOString().replace("T", " ").replace("Z", "").split(".")[0];
}
