import { createClient } from "@clickhouse/client";
import { getClickhouseConfig } from "juava";
import { getServerEnv } from "./serverEnv";

const serverEnv = getServerEnv();
const chConfig = getClickhouseConfig(serverEnv);

export function createConsoleClickHouseClient(requestTimeout: number) {
  return createClient({
    url: chConfig.url,
    username: chConfig.username,
    password: chConfig.password,
    database: chConfig.database,
    request_timeout: requestTimeout,
    compression: {
      response: true,
    },
  });
}

export const clickhouse = createConsoleClickHouseClient(180000);

export function dateToClickhouse(date: Date): string {
  return date.toISOString().replace("T", " ").replace("Z", "").split(".")[0];
}
