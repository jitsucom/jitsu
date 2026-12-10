import { Client, types } from "pg";
import Cursor from "pg-cursor";
import { z } from "zod";
import { Parser } from "node-sql-parser";
import { ModelDefinition } from "./schema";
import { createSqlDialect, decodeDelete, mapSqlCode } from "./sql";
import {
  boundedPreview,
  decodeRecord,
  decodeJson,
  numericDeleteValue,
  previewByteLimit,
  previewRowLimit,
  previewSizeError,
} from "./reader";
import type { WarehouseReader } from "./types";
import { StreamDeadline } from "./stream-deadline";
import { assertHostAllowed, guardedStream, warehouseHostGuard } from "./local-guard";
const pgCredentials = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(5432),
  database: z.string().min(1),
  username: z.string().default("postgres"),
  password: z.string().optional(),
  sslMode: z.enum(["disable", "require", "verify-ca", "verify-full"]).default("require"),
  sslServerCA: z.string().optional(),
  sslClientCert: z.string().optional(),
  sslClientKey: z.string().optional(),
  defaultSchema: z.string().default("public"),
});
/**
 * Preserve exact wire text for INT8 (20), NUMERIC (1700), DATE (1082),
 * TIMESTAMP (1114) and TIMESTAMPTZ (1184). JS numbers cannot represent every
 * bigint/decimal, and pg's Date decoding loses timestamp microseconds and can
 * apply the process timezone. Models need exact keys, checkpoint values and
 * destination payloads across reads/resumes, so these values stay strings.
 * Keep the override local to this reader and pass it to both Client and Cursor:
 * pg-cursor owns its result decoding too. Known arrays of these types retain
 * string elements and nulls. Keep JSON wire text here and decode it after fetching:
 * pg-cursor does not catch exceptions from type parsers, so invalid/overflowing
 * JSON must fail inside our async reader rather than its socket event handler.
 * Other types use pg's normal parsers.
 */
export const losslessTypes = {
  getTypeParser(oid: number, format?: string) {
    if ([20, 1700, 1082, 1114, 1184, 114, 3802].includes(oid)) return (value: string) => value;
    // Use pg's text-array parser to retain nested shape/nulls without converting
    // exact numeric or temporal elements through Number/Date.
    if ([1016, 1231, 1182, 1115, 1185, 199, 3807].includes(oid)) {
      const textArrayOid: number = 1009; // Array OIDs are absent from pg-types' builtins enum.
      return types.getTypeParser(textArrayOid, "text");
    }
    return types.getTypeParser(oid, format as "text");
  },
};

function decodeJsonColumn(value: unknown, type: string): unknown {
  if (type === "114" || type === "3802") return decodeJson(value);
  if (type === "199" || type === "3807") {
    // Recurse only through SQL array dimensions; each JSON element is parsed once.
    const decodeArray = (item: unknown): unknown => (Array.isArray(item) ? item.map(decodeArray) : decodeJson(item));
    return decodeArray(value);
  }
  return value;
}

const parser = new Parser();
const postgresLexing = {
  lineCommentPrefixes: ["--"],
  backslashEscapes: (query: string, i: number) =>
    query[i] === "'" && /[eE]/.test(query[i - 1] ?? "") && !/[\w$\u0080-\uFFFF]/.test(query[i - 2] ?? ""),
  dollarQuote(query: string, i: number) {
    if (query[i] === "$" && !/[\w$\u0080-\uFFFF]/.test(query[i - 1] ?? ""))
      return query.slice(i).match(/^\$(?:[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/)?.[0];
  },
};
export const postgresSql = createSqlDialect({
  ...postgresLexing,
  parse(query) {
    try {
      return parser.astify(query, { database: "Postgresql" });
    } catch (error) {
      // node-sql-parser rejects AT TIME ZONE after expressions such as (now() - interval '1 hour').
      // https://github.com/taozhi8833998/node-sql-parser/issues/2651
      // For read-only AST inspection only, represent it as another binary operator. Both operands
      // (including subqueries) remain visible to the policy. Never execute this surrogate SQL:
      // validateQuery/compileModel retain the original query. Keep offsets/newlines for diagnostics.
      const inspectionSql = mapSqlCode(query, postgresLexing, code =>
        code.replace(
          /(?<![\w$\u0080-\uFFFF])AT[ \t\r\n]+TIME[ \t\r\n]+ZONE(?![\w$\u0080-\uFFFF])/gi,
          operator => "||" + operator.slice(2).replace(/[^\r\n]/g, " ")
        )
      );
      if (inspectionSql === query) throw error;
      return parser.astify(inspectionSql, { database: "Postgresql" });
    }
  },
  quoteColumn: name => '"' + name.replaceAll('"', '""') + '"',
  // Known OIDs decoded as string/number/boolean by losslessTypes and pg's text
  // parsers. Fail closed for custom/structured types; SQL can cast them to text.
  supportsPrimaryKeyType: type =>
    /^(16|18|19|20|21|23|25|26|700|701|1042|1043|1082|1083|1114|1184|1266|1700|2950)$/.test(type),
  // Boolean and numeric/text 0/1 representations. Metadata cannot prove values;
  // decodeDelete still rejects anything other than true/false, 0/1 or null.
  supportsDeleteType: type => /^(16|18|19|20|21|23|25|26|700|701|1042|1043|1700)$/.test(type),
  supportsCursorType(cursorType, warehouseType) {
    return {
      timestamp: /^(1082|1114|1184)$/,
      number: /^(20|21|23|700|701|1700)$/,
      string: /^(25|1042|1043|2950)$/,
    }[cursorType].test(warehouseType);
  },
  createParameters() {
    const values: string[] = [];
    return {
      values,
      queryParams: {},
      bind(value) {
        values.push(value);
        return "$" + values.length;
      },
    };
  },
  lookbackPredicate: (column, parameter, seconds) =>
    column + " >= (" + parameter + "::timestamp with time zone - INTERVAL '" + seconds + " seconds')",
});

/** Internal preview projection; sql must already have passed postgresSql.validateQuery. */
export function compilePostgresPreview(sql: string, columnCount: number) {
  const fields = Array.from({ length: columnCount }, (_, i) => `c${i}`);
  // Materialize once so volatile SELECT expressions cannot differ between sizing
  // and delivery. record_out uses native text output, not JSON casts that could
  // hide large wire values. Sizing happens in Postgres; row 101 is only a marker.
  return {
    text: `WITH preview_source(n${fields.map(f => `, ${f}`).join("")}) AS MATERIALIZED (
      SELECT pg_catalog.row_number() OVER (), model.* FROM (${sql}\n) AS model LIMIT ${previewRowLimit + 1}
    ), preview_sized AS MATERIALIZED (
      SELECT *, pg_catalog.sum(CASE WHEN n <= ${previewRowLimit}
        THEN pg_catalog.octet_length(pg_catalog.record_out(ROW(${fields.join(", ")}))::pg_catalog.text)::bigint
        ELSE 0 END) OVER () > $1 AS oversized
      FROM preview_source
    ) SELECT n, oversized${fields
      .map(f => `, CASE WHEN n <= ${previewRowLimit} AND NOT oversized THEN ${f} END AS ${f}`)
      .join("")}
      FROM preview_sized ORDER BY n`,
    values: [previewByteLimit],
    rowMode: "array" as const,
  };
}

export function createPostgresReader(input: Record<string, any>): WarehouseReader {
  const config = pgCredentials.parse(input);
  const guard = warehouseHostGuard(input);
  assertHostAllowed(config.host, guard);
  const clients = new Set<Client>();
  let closed = false;
  async function connect(signal?: AbortSignal, streaming = false) {
    signal?.throwIfAborted();
    if (closed) throw new Error("Reader is closed");
    const client = new Client({
      stream: guardedStream(guard),
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.username,
      password: config.password,
      ssl:
        config.sslMode === "disable"
          ? false
          : {
              rejectUnauthorized: config.sslMode !== "require",
              ca: config.sslServerCA,
              cert: config.sslClientCert,
              key: config.sslClientKey,
              ...(config.sslMode === "verify-ca" ? { checkServerIdentity: () => undefined } : {}),
            },
      connectionTimeoutMillis: 10_000,
      statement_timeout: streaming ? 7_200_000 : 30_000,
      types: losslessTypes,
      options: "-c default_transaction_read_only=on -c timezone=UTC -c standard_conforming_strings=on",
    });
    clients.add(client);
    // Terminating our dedicated connection cancels an active server query, including
    // an in-flight cursor read. Never cancel a pooled connection owned by another run.
    const abort = () => {
      void client.end().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    client.on("error", () => {}); // active query promises still reject
    const release = async () => {
      signal?.removeEventListener("abort", abort);
      clients.delete(client);
      await client.end().catch(() => {});
    };
    try {
      await client.connect();
      signal?.throwIfAborted();
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SELECT set_config('search_path', quote_ident($1), true)", [config.defaultSchema]);
      return { client, release };
    } catch (e) {
      await release();
      throw e;
    }
  }
  async function probe(client: Client, query: string) {
    const result = await client.query(`SELECT * FROM (${query}\n) AS model LIMIT 0`);
    return result.fields.map(f => ({ name: f.name, type: String(f.dataTypeID) }));
  }
  return {
    sql: postgresSql,
    async columns(query, signal) {
      const sql = postgresSql.validateQuery(query);
      const { client, release } = await connect(signal);
      try {
        return await probe(client, sql);
      } finally {
        await release();
      }
    },
    async preview(query, signal) {
      const sql = postgresSql.validateQuery(query);
      const { client, release } = await connect(signal);
      try {
        const columns = await probe(client, sql);
        // The server guards the complete result before pg can decode any payload.
        const result = await client.query(compilePostgresPreview(sql, columns.length));
        signal?.throwIfAborted();
        if (result.rows.some(row => row[1])) throw new Error(previewSizeError);
        const rows = result.rows.map(row =>
          Number(row[0]) > previewRowLimit
            ? {}
            : Object.fromEntries(columns.map((c, i) => [c.name, decodeJsonColumn(row[i + 2], c.type)]))
        );
        return boundedPreview(columns, rows);
      } finally {
        await release();
      }
    },
    async *stream(input, after, signal) {
      const model = ModelDefinition.parse(input);
      const sql = postgresSql.validateQuery(model.query);
      const time = new StreamDeadline(signal);
      let release: (() => Promise<void>) | undefined;
      try {
        const connection = await connect(time.signal, true);
        release = connection.release;
        const { client } = connection;
        const columns = await time.read(() => probe(client, sql));
        const compiled = postgresSql.compileModel(model, columns, after);
        const numericDelete = /^(20|21|23|26|700|701|1700)$/.test(
          columns.find(c => c.name === model.deleteColumn)?.type ?? ""
        );
        const cursor = client.query(new Cursor(compiled.query, compiled.values, { types: losslessTypes }));
        let first = true;
        while (true) {
          // The first fetch performs the sort/window query, which may legitimately
          // take longer than a stalled socket read. Keep the overall deadline.
          const rows = await (first
            ? time.wait(() => cursor.read(model.pageSize))
            : time.read(() => cursor.read(model.pageSize)));
          first = false;
          if (!rows.length) break;
          for (const row of rows) {
            time.signal.throwIfAborted();
            for (const column of columns) row[column.name] = decodeJsonColumn(row[column.name], column.type);
            const record = decodeRecord({ ...model, deleteColumn: undefined }, row);
            if (model.deleteColumn) {
              const value = row[model.deleteColumn];
              record.deleted = decodeDelete(numericDelete ? numericDeleteValue(value) : value);
            }
            yield record;
          }
        }
      } finally {
        // This dedicated connection owns the transaction and portal. Closing it
        // releases both; cursor.close() would wait forever after a socket abort.
        time.close();
        await release?.();
      }
    },
    async close() {
      closed = true;
      await Promise.all([...clients].map(c => c.end().catch(() => {})));
      clients.clear();
    },
  };
}
