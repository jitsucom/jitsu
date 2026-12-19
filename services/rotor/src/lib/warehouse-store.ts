// Uses the web client (fetch-based) so it works inside the Deno functions-server.
// The node client relies on http.Agent with setTimeout().unref(), which Deno's
// WHATWG-spec setTimeout (returns a number) does not support.
import { createClient } from "@clickhouse/client-web";
import { getLog, getSingleton, newError, parseNumber, Singleton } from "juava";
import { Parser } from "node-sql-parser";
import {
  createGuardedFetch,
  EnrichedConnectionConfig,
  EntityStore,
  isBlockedAddressError,
  parseHostPort,
  StoreMetrics,
  warehouseGuardFromEnv,
} from "@jitsu/core-functions-lib";
import { getServerEnv } from "../serverEnv";
const parser = new Parser();

const log = getLog("warehouseStore");
const serverEnv = getServerEnv();

const warehouses: Record<string, Singleton<any>> = {};

const warehouseTimeoutMs = parseNumber(serverEnv.WAREHOUSE_TIMEOUT_MS, 1000);

interface WarehouseStore {
  query: (query: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any[]>;
  close?: () => void;
}

export async function warehouseQuery(
  workspaceId: string,
  connStore: EntityStore<EnrichedConnectionConfig>,
  conId: string,
  query: string,
  params: Record<string, any>,
  storeMetrics?: StoreMetrics,
  timeoutMs?: number
) {
  const con = connStore.getObject(conId);
  if (!con || con.workspaceId !== workspaceId) {
    throw newError(`Warehouse with id ${conId} not found`);
  }
  if (con.type !== "clickhouse") {
    throw newError(`Only Clickhouse warehouse is currently supported`);
  }
  let singleTon = warehouses[`${con.id}-${con.credentialsHash}`];
  if (!singleTon) {
    singleTon = getSingleton(
      `warehouse-${con.id}-${con.credentialsHash}`,
      () => {
        log.atInfo().log(`Connecting to ClickHouse warehouse of con: ${con.id}`);
        const cl = getClickhouseWarehouse(workspaceId, conId, con.credentials, storeMetrics);
        log.atInfo().log(`Connected successfully ClickHouse warehouse of con: ${con.id}`);
        return cl;
      },
      {
        optional: true,
        ttlSec: 60 * 60,
        cleanupFunc: async client => {
          log.atInfo().log(`Closing ClickHouse warehouse of con: ${con.id}`);
          client.close?.();
        },
      }
    );
    warehouses[`${con.id}-${con.credentialsHash}`] = singleTon;
  }
  const wh = await singleTon.waitInit();
  try {
    return await wh.query(query, params, timeoutMs);
  } catch (e) {
    // The refusal is in the cause of a "fetch failed" error; the function only gets to see the message
    throw isBlockedAddressError(e) ? new Error("Warehouse host is not a public address") : e;
  }
}

const getClickhouseWarehouse = (
  workspaceId: string,
  conId: string,
  cred: any,
  storeMetrics?: StoreMetrics
): WarehouseStore => {
  const client = getClickhouseClient(cred);
  return {
    query: async (query: string, query_params?: Record<string, any>, timeoutMs?: number) => {
      let status = "success";
      let table = "_unknown_";
      const start = Date.now();
      try {
        const splits = (parser.tableList(query)[0] || "_unknown_").split("::");
        table = splits[splits.length - 1];
      } catch (e) {}
      try {
        //replace named parameters in query (like :paramName or @param_name) with clickhouse positional parameters (like {paramName: Int32})
        query = query.replace(/[:@](\w+)/g, (match, paramName) => {
          let t = "String";
          const param = query_params?.[paramName];
          switch (typeof param) {
            case "number":
              if (Number.isInteger(param)) {
                t = "Int64";
              } else {
                t = "Float64";
              }
              break;
            case "boolean":
              t = "UInt8";
              break;
            case "undefined":
              throw newError(`Parameter ${paramName} is not provided`);
            default:
              if (param == null) {
                t = "Nullable(String)";
              } else if (Array.isArray(param)) {
                query_params![paramName] = JSON.stringify(param);
              }
          }
          return `{${paramName}: ${t}}`;
        });
        const res = await client.query({
          query,
          query_params,
          abort_signal: AbortSignal.timeout(timeoutMs || warehouseTimeoutMs),
          format: "JSONEachRow",
        });
        return res.json();
      } catch (e: any) {
        if (e.message === "The user aborted a request.") {
          status = "timeout";
          e = new Error(`Query execution exceeded ${timeoutMs || warehouseTimeoutMs}ms timeout. Aborted.`);
        } else {
          status = "error";
        }
        throw e;
      } finally {
        const ms = Date.now() - start;
        if (storeMetrics) {
          storeMetrics.warehouseStatus(conId, table, status, ms);
        }
        log
          .atInfo()
          .log(
            `[${conId}] query: ${query} params: ${JSON.stringify(
              query_params
            )} table: ${table} status: ${status} ms: ${ms}`
          );
      }
    },
    close: async () => {
      await client.close();
    },
  };
};

// With FETCH_FORBID_LOCAL the host of a customer's ClickHouse is held to the same rule as a function's fetch: it must
// be public, or in FETCH_LOCAL_WHITELIST or WAREHOUSE_LOCAL_WHITELIST (the latter is for warehouses only). The check
// is made when the connection is opened (see createGuardedAgent).
const localGuard = warehouseGuardFromEnv();
const guardedFetch = localGuard ? createGuardedFetch(localGuard) : undefined;

export const clickhouseClientOptions = (cred: any, fetchImpl: unknown = guardedFetch) => {
  // host[:port] only: a path, query, fragment or userinfo in the setting must not become part of the URL
  const { host, port } = parseHostPort(String(cred.hosts?.[0] ?? ""));
  const scheme = cred.protocol === "http" ? "http" : "https";
  return {
    url: `${scheme}://${host}:${port ?? (scheme === "http" ? 8123 : 8443)}/`,
    database: cred.database,
    username: cred.username,
    password: cred.password,
    // A provisioned warehouse is one Jitsu created: its host is set by the server (the API refuses the flag on
    // create and update), so it is not subject to the guard for customer-chosen hosts.
    ...(fetchImpl && cred.provisioned !== true ? { fetch: fetchImpl as typeof fetch } : {}),
  };
};

const getClickhouseClient = (cred: any) => {
  const options = clickhouseClientOptions(cred);
  log.atDebug().log(`Connecting to ${options.url} with ${cred.username}`);
  return createClient(options);
};
