import { PrismaClient } from "@prisma/client";
import { Pool, PoolClient } from "pg";
import Cursor from "pg-cursor";
import { getSingleton, namedParameters, requireDefined, stopwatch, hideSensitiveInfo } from "juava";
import { getServerLog } from "./log";
import { isReadOnly } from "./maintenance";
import { isTruish } from "../shared/chores";
import { getServerEnv } from "./serverEnv";

export type Handler = (row: Record<string, any>) => Promise<boolean | undefined | void> | (boolean | undefined | void);

//we will need to support named params in future
export type ParamValues = any[] | Record<string, any>;
const log = getServerLog("db");

type PgHelper = {
  streamQuery(query: string, values?: ParamValues | Handler, handler?: Handler | undefined): Promise<{ rows: number }>;
};

/**
 * The stack frames of an error, without its message. Postgres puts the offending value in an error's message
 * (`invalid input syntax for type integer: "…"`), and V8 repeats the message on the first line of `stack`, so logging `stack`
 * as it is would log the value. Every occurrence of the message is cut out first (a value can itself contain a line that looks
 * like a frame), then only the `at …` lines are kept.
 */
function stackFramesOnly(e: any): string | undefined {
  if (typeof e?.stack !== "string") return undefined;
  const withoutMessage = e.message ? e.stack.split(String(e.message)).join("") : e.stack;
  return withoutMessage
    .split("\n")
    .filter((line: string) => /^\s+at /.test(line))
    .join("\n");
}

/**
 * What a failed query may log: the fields that say what went wrong without quoting a value, the error's name and its stack
 * frames. The error's own message and detail are left out on purpose: Postgres puts the offending value in them
 * (`Key (…)=(…) already exists`), and query parameters can be secrets or personal data. The same goes for an error thrown by
 * the row handler, which runs inside the same `try`.
 */
function safeDbErrorFields(e: any) {
  return {
    name: e?.name,
    code: e?.code,
    severity: e?.severity,
    constraint: e?.constraint,
    table: e?.table,
    column: e?.column,
    position: e?.position,
    stack: stackFramesOnly(e),
  };
}

const pgHelper: PgHelper = {
  async streamQuery(
    query: string,
    _values: ParamValues | Handler,
    _handler: Handler | undefined
  ): Promise<{ rows: number }> {
    const values = typeof _values === "function" ? undefined : _values;
    const handler =
      typeof _values === "function"
        ? _values
        : requireDefined(
            _handler,
            "handler is not defined. It should be passed as second 3rd argument of streamQuery()"
          );
    const { query: processedQuery, values: processedParams } = namedParameters(query, values || []);
    const sw = stopwatch();
    let totalRows = 0;
    let cursor: Cursor = undefined;
    const client: PoolClient = await db.pgPool().connect();
    try {
      cursor = client.query(new Cursor(processedQuery, processedParams));
      let rows = await cursor.read(100);
      while (rows.length > 0) {
        for (let i = 0; i < rows.length; i++) {
          const abort = await handler(rows[i]);
          if (abort) {
            return { rows: totalRows };
          }
          totalRows++;
        }
        rows = await cursor.read(100);
      }
    } catch (e) {
      // the parameter values can be secrets or personal data: log how many, not what, and no message that may quote them
      log
        .atError()
        .log(
          `Error executing query: \n${processedQuery}\n with ${processedParams.length} parameter(s) (values are not logged)`,
          safeDbErrorFields(e)
        );
      // A plain error, with neither the Postgres message (it quotes the value) nor the original as a cause (the logger prints a
      // cause's stack, and the first line of that is the message). It reaches the API layer, which logs it and returns it.
      throw new Error("Error executing the query. See query in logs");
    } finally {
      if (cursor) {
        await cursor.close(() => {
          client.release();
        });
      } else if (client) {
        client.release();
      }
    }

    // the parameter values can be secrets or personal data: how many, not what
    log
      .atDebug()
      .log(`Query executed in ${sw.elapsedMs()}ms (${processedParams.length} parameter(s)): ${processedQuery}`);

    return { rows: totalRows };
  },
};

export const db = {
  prisma: getSingleton<PrismaClient>("prisma", createPrisma),
  pgPool: getSingleton<Pool>("pg", createPg),
  pgHelper: () => pgHelper,
} as const;

export type DatabaseConnection = typeof db;

export type PrismaSSLMode = "disable" | "prefer" | "require" | "no-verify";

export function createPg(): Pool {
  const serverEnv = getServerEnv();
  const connectionUrl = getApplicationDatabaseUrl();
  const parsedUrl = new URL(connectionUrl);
  const schema = parsedUrl.searchParams.get("schema");
  if (schema !== "newjitsu") {
    const tBorder = `┌─────────────────────────────────────────────────────────────────────┐`;
    const bBorder = `└─────────────────────────────────────────────────────────────────────┘`;
    const msg = [
      "\n",
      tBorder,
      `│ Jitsu requires to connect to the database with "newjitsu" schema`.padEnd(tBorder.length - 2, " ") + "│",
      bBorder,
    ].join("\n");
    log.atError().log(msg);
    throw new Error(`Invalid schema ${schema} in database connection URL. Expected 'newjitsu' schema.`);
  }
  const sslMode = parsedUrl.searchParams.get("sslmode") || ("disable" as PrismaSSLMode);

  const pool = new Pool({
    max: 20,
    idleTimeoutMillis: 600000,
    connectionString: requireDefined(serverEnv.DATABASE_URL, "env.DATABASE_URL is not defined"),
    ssl: sslMode === "no-verify" ? { rejectUnauthorized: false } : undefined,
    application_name: (parsedUrl.searchParams.get("application_name") || "console") + "-raw-pg",
  });
  pool.on("connect", async client => {
    log
      .atInfo()
      .log(
        `Connecting new client ${hideSensitiveInfo(connectionUrl)}. Pool stat: idle=${pool.idleCount}, waiting=${
          pool.waitingCount
        }, total=${pool.totalCount}` + (schema ? `. Default schema: ${schema}` : "")
      );
    //this is commented on purpose, it won't work for pgbouncer in transaction mode https://www.pgbouncer.org/features.html
    //let's leave it commented for information purposes
    // if (schema) {
    //   await client.query(`SET search_path TO "${schema}"`);
    // }
  });
  pool.on("error", error => {
    log.atError().withCause(error).log("Pool error");
  });
  return pool;
}

const mutationActions = ["create", "update", "upsert", "delete"];

export function getApplicationDatabaseUrl(): string {
  const serverEnv = getServerEnv();
  return requireDefined(
    serverEnv.APP_DATABASE_URL || serverEnv.DATABASE_URL,
    "neither env.DATABASE_URL, nor env.APP_DATABASE_URL is not defined"
  );
}

export function isUsingPgBouncer() {
  return isTruish(new URL(getApplicationDatabaseUrl()).searchParams.get("pgbouncer"));
}

export function createPrisma(): PrismaClient {
  const serverEnv = getServerEnv();
  // @ts-ignore
  if (typeof window !== "undefined") {
    log
      .atWarn()
      .log(
        "Prisma initialization is called from browser. Unless the code makes an actual call to prisma, nothing will happen. See stacktrace for more info.",
        new Error().stack
      );
    return new Proxy(
      {},
      {
        get: (target, name) => {
          throw new Error(`PrismaClient not available in browser (attempted to access ${name.toString()})`);
        },
      }
    ) as PrismaClient;
  }
  log.atInfo().log("Initializing prisma");
  const prisma = new PrismaClient({
    datasources: {
      db: {
        url: getApplicationDatabaseUrl(),
      },
    },
    log: [
      {
        emit: "event",
        level: "query",
      },
      {
        emit: "stdout",
        level: "error",
      },
      {
        emit: "stdout",
        level: "info",
      },
      {
        emit: "stdout",
        level: "warn",
      },
    ],
  });
  let queryCounter = 0;

  // prisma.$use(async (params, next) => {
  //   const before = Date.now()
  //
  //   const actionDescription = `${params.model ? params.model + "." : ""}${params.action}`
  //   getLog().debug(`>>>>>>>> START prisma action ${actionDescription} `)
  //
  //   const result = await next(params)
  //
  //   const after = Date.now()
  //
  //   getLog().debug(
  //     `<<<<<<<<< END prisma action ${actionDescription} ${params.dataPath} took ${after - before}ms. Result size: ${
  //       Array.isArray(result) ? result.length : 1
  //     }`
  //   )
  //
  //   return result
  // })
  prisma.$on("query", e => {
    if (serverEnv.CONSOLE_DATABASE_DEBUG) {
      // The parameters of a statement on the password table are the password hashes (a new user, a password change, the rewrite of an old hash on login,
      // which binds the old hash and the new one): they stay out of the log, whatever the statement is. The text of the statement is still logged.
      const params = e.query.includes('"UserPassword"') ? "[parameters not logged: password table]" : e.params;
      log
        .atDebug()
        .log(
          `SQL executed ${queryCounter++}. Duration: ${e.duration}ms: ${e.query.replaceAll("\n", " ").trim()}${
            params !== "[]" ? " " + params : ""
          }`
        );
    }
  });
  // Read-only backstop is *always* attached but checked per-operation against the
  // current maintenance state (cached with a short TTL in lib/server/maintenance.ts),
  // so toggling MAINTENANCE / MAINTENANCE_CONFIG_FILE takes effect within ~10s
  // without restarting the process. Routes that handle this layer's rejection
  // (incidental writes during reads) must wrap their write call in try/catch
  // — see `userApiToken.update({lastUsed:...})` in lib/api.ts and
  // `savePreferences` in pages/api/workspace/[workspaceIdOrSlug]/index.ts.
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ operation, args, query }) {
          if (isReadOnly() && mutationActions.find(candidate => operation.indexOf(candidate) === 0)) {
            throw new Error(`Prisma operation ${operation} is not allowed in read-only mode`);
          }
          return query(args);
        },
      },
    },
  }) as typeof prisma;
}
