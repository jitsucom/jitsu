import { createClient } from "@clickhouse/client";
import { z } from "zod";
import { Parser } from "node-sql-parser";
import { ModelDefinition } from "./schema";
import { createSqlDialect, decodeDelete } from "./sql";
import { boundedPreview, decodeRecord, numericDeleteValue } from "./reader";
import type { WarehouseReader } from "./types";
import { StreamDeadline } from "./stream-deadline";
import { spoolJsonRows } from "./stream-spool";
import { createGuardedHttpAgent } from "@jitsu/core-functions-lib";
import { assertHostAllowed, warehouseHostGuard } from "./local-guard";
const chCredentials = z.object({
  protocol: z.enum(["http", "https"]),
  hosts: z.array(z.string().min(1)).min(1),
  database: z.string().default("default"),
  username: z.string().default("default"),
  password: z.string(),
});

// LowCardinality is a storage encoding, not part of the bound scalar value.
function unwrapLowCardinality(type: string): string {
  return type.replace(/^LowCardinality\((.*)\)$/, "$1");
}

const checkpointScalarType =
  /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|String|FixedString\([1-9]\d*\)|UUID|Date|Date32|DateTime(?:\('[A-Za-z0-9_/+-]+'\))?|DateTime64\(\d+(?:,\s*'[A-Za-z0-9_/+-]+')?\)|Decimal(?:32|64|128|256)?\(\d+(?:,\s*\d+)?\))$/;

/** Shared by save-time validation and binding; never interpolate unchecked metadata. */
function checkpointType(type: string): string {
  const parameterType = unwrapLowCardinality(type);
  const scalar = parameterType.replace(/^Nullable\((.*)\)$/, "$1");
  if (!checkpointScalarType.test(scalar)) {
    throw new Error("Unsupported checkpoint type: " + type);
  }
  return parameterType;
}

const parser = new Parser();
export const clickhouseSql = createSqlDialect({
  // node-sql-parser 5.4.0 has no ClickHouse dialect. Accept its portable MySQL
  // SELECT subset; never fall back to executing SQL that could not be parsed.
  parse: query => parser.astify(query, { database: "MySQL" }),
  lineCommentPrefixes: ["--", "#"],
  backslashEscapes: () => true,
  quoteColumn: name => "`" + name.replaceAll("\\", "\\\\").replaceAll("`", "``") + "`",

  supportsPrimaryKeyType(type) {
    const scalar = unwrapLowCardinality(type).replace(/^Nullable\((.*)\)$/, "$1");
    // JSON scalar decoding is broader than safe checkpoint binding. Enum and
    // timestamp timezone metadata is only classified here, never interpolated.
    return (
      checkpointScalarType.test(scalar) ||
      /^(?:Bool|IPv4|IPv6|Enum(?:8|16)\(.*\)|DateTime\('[^']+'\)|DateTime64\(\d+,\s*'[^']+'\))$/s.test(scalar)
    );
  },

  supportsCursorType(cursorType, warehouseType) {
    const unwrapped = unwrapLowCardinality(warehouseType).replace(/^Nullable\((.*)\)$/, "$1");
    return {
      timestamp: /^(Date|Date32|DateTime(?:\(.*\))?|DateTime64\(.*\))$/,
      number: /^(U?Int\d+|Float\d+|Decimal\w*\(.*\))$/,
      string: /^(String|FixedString\([1-9]\d*\)|UUID)$/,
    }[cursorType].test(unwrapped);
  },
  supportsDeleteType(type) {
    const scalar = unwrapLowCardinality(type).replace(/^Nullable\((.*)\)$/, "$1");
    // Enum labels may be '0'/'1'; wider FixedString pads with NULs and cannot
    // represent those exact values. Nullable(Nothing) represents only null.
    return (
      /^(?:Bool|U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Decimal(?:32|64|128|256)?\(\d+(?:,\s*\d+)?\)|String|FixedString\(1\)|Enum(?:8|16)\(.*\))$/s.test(
        scalar
      ) || type === "Nullable(Nothing)"
    );
  },
  validateCheckpointType: checkpointType,
  createParameters() {
    const queryParams: Record<string, string> = {};
    return {
      values: [],
      queryParams,
      bind(value, type, index) {
        const parameterType = checkpointType(type);
        queryParams["p" + index] = value;
        // ISO output carries the exact UTC instant. Native timestamp parameters
        // expect wall-clock text; parse explicitly without losing fractional digits.
        const scalar = parameterType.replace(/^Nullable\((.*)\)$/, "$1");
        const timestamp = scalar.match(/^DateTime64\((\d+)(?:,\s*('[^']+'))?\)$/);
        if (timestamp) {
          // BestEffort misparses negative fractional epochs on ClickHouse 25.4.
          // Our ISO output is UTC: bind its unchanged digits as native UTC text,
          // without a JS Date/Number round trip that would lose submilliseconds.
          const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value);
          if (utc) queryParams["p" + index] = value.slice(0, -1).replace("T", " ");
          const timezone = utc ? "'UTC'" : timestamp[2];
          return `toDateTime64({p${index}: String}, ${timestamp[1]}${timezone ? `, ${timezone}` : ""})`;
        }
        const seconds = scalar.match(/^DateTime(?:\(('[^']+')\))?$/);
        if (seconds) return `parseDateTimeBestEffort({p${index}: String}${seconds[1] ? `, ${seconds[1]}` : ""})`;
        return "{p" + index + ": " + parameterType + "}";
      },
    };
  },
  lookbackPredicate: (column, parameter, seconds) => column + " >= subtractSeconds(" + parameter + ", " + seconds + ")",
});

export function createClickHouseReader(input: Record<string, any>): WarehouseReader {
  const config = chCredentials.parse(clickHouseHttpConfig(input));
  const host = config.hosts[0];
  // Match the destination's host[:port] contract; reject URL params/userinfo that
  // could override readonly settings or credentials in the ClickHouse client.
  const url = new URL(`${config.protocol}://${host}`);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("Expected a ClickHouse host[:port]");
  // URL normalizes explicit :443/:80 to an empty port; those proxies must not
  // silently move to ClickHouse's native HTTP(S) defaults.
  if (!url.port && !/:\d+\/?$/.test(host.trim())) url.port = config.protocol === "https" ? "8443" : "8123";
  const guard = warehouseHostGuard(input);
  assertHostAllowed(url.hostname, guard);
  // The client destroys the agent it is given when it is closed, so every client gets its own.
  const guardedAgent = () =>
    guard ? { http_agent: createGuardedHttpAgent(config.protocol === "https", guard, { maxSockets: 2 }) } : {};
  const clientOptions = {
    url: url.toString(),
    username: config.username,
    password: config.password,
    database: config.database,
    request_timeout: 30_000,
    max_open_connections: 2,
    clickhouse_settings: {
      readonly: "1" as const,
      max_execution_time: 30,
      max_memory_usage: "268435456",
      output_format_json_quote_64bit_integers: 1,
      output_format_json_quote_decimals: 1,
      // Otherwise NaN/Infinity become JSON null, hiding invalid flags/keys.
      output_format_json_quote_denormals: 1,
      // Local wall-clock output collapses distinct instants during DST fallback.
      // Preserve timezone and subsecond precision in payloads, keys and cursors.
      date_time_output_format: "iso" as const,
    },
  } satisfies NonNullable<Parameters<typeof createClient>[0]>;
  const client = createClient({ ...clientOptions, ...guardedAgent() });
  const streams = new Map<ReturnType<typeof createClient>, StreamDeadline>();
  async function columns(query: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = await client.query({
      query: `SELECT * FROM (${query}\n) AS model LIMIT 0`,
      format: "JSON",
      abort_signal: signal,
    });
    try {
      const meta = (await result.json()).meta;
      if (!meta) throw new Error("Warehouse did not return column metadata");
      return meta;
    } finally {
      result.close();
    }
  }
  return {
    sql: clickhouseSql,
    columns(query, signal) {
      return columns(clickhouseSql.validateQuery(query), signal);
    },
    async preview(query, signal) {
      const sql = clickhouseSql.validateQuery(query);
      const cols = await columns(sql, signal);
      signal?.throwIfAborted();
      const result = await client.query({
        query: `SELECT * FROM (${sql}\n) AS model LIMIT 101`,
        format: "JSONEachRow",
        abort_signal: signal,
        clickhouse_settings: { max_result_bytes: "2000000", result_overflow_mode: "throw" },
      });
      try {
        const rows: Record<string, unknown>[] = [];
        for await (const chunk of result.stream<Record<string, unknown>>()) {
          for (const item of chunk) {
            rows.push(item.json());
            boundedPreview(cols, rows);
          }
        }
        return boundedPreview(cols, rows);
      } finally {
        result.close();
      }
    },
    async *stream(input, after, signal) {
      const model = ModelDefinition.parse(input);
      const sql = clickhouseSql.validateQuery(model.query);
      const cols = await columns(sql, signal);
      const compiled = clickhouseSql.compileModel(model, cols, after);
      const numericDelete = /^(?:U?Int\d+|Float\d+|Decimal\w*\(.*\))$/.test(
        unwrapLowCardinality(cols.find(c => c.name === model.deleteColumn)?.type ?? "").replace(
          /^Nullable\((.*)\)$/,
          "$1"
        )
      );
      const floatIdentityColumns = [...model.primaryKey, ...(model.cursor ? [model.cursor.column] : [])].filter(name =>
        /^Float(?:32|64)$/.test(
          unwrapLowCardinality(cols.find(c => c.name === name)?.type ?? "").replace(/^Nullable\((.*)\)$/, "$1")
        )
      );
      signal?.throwIfAborted();
      // Socket inactivity also includes time our consumer spends persisting a page.
      // Disable that timer for streaming only; bound actual reads and total extraction
      // separately. Preview/metadata keep their short query and socket deadlines.
      const deadline = new StreamDeadline(signal);
      const streaming = createClient({
        ...clientOptions,
        ...guardedAgent(),
        request_timeout: 0,
        clickhouse_settings: { ...clientOptions.clickhouse_settings, max_execution_time: 7200 },
      });
      streams.set(streaming, deadline);
      try {
        const result = await deadline.wait(() =>
          streaming.query({
            query: compiled.query,
            query_params: compiled.queryParams,
            format: "JSONEachRow",
            abort_signal: deadline.signal,
            clickhouse_settings: { max_block_size: String(model.pageSize) },
          })
        );
        const iterator = result.stream<Record<string, unknown>>()[Symbol.asyncIterator]();
        const rows = async function* () {
          let first = true;
          for (;;) {
            // Some servers/proxies send headers before query execution finishes.
            const chunk = await (first ? deadline.wait(() => iterator.next()) : deadline.read(() => iterator.next()));
            first = false;
            if (chunk.done) break;
            for (const item of chunk.value) yield item.text;
          }
        };
        // ClickHouse/proxies can time out a paused HTTP response even with the
        // client timer disabled. Fully drain this single query to bounded disk.
        for await (const row of spoolJsonRows<Record<string, unknown>>(rows(), deadline.signal)) {
          const record = decodeRecord({ ...model, deleteColumn: undefined }, row);
          for (const name of floatIdentityColumns)
            if (!Number.isFinite(Number(row[name])))
              throw new Error(
                "ClickHouse keys and cursors must contain finite values; filter or cast non-finite values in the model query"
              );
          if (model.deleteColumn) {
            const value = row[model.deleteColumn];
            record.deleted = decodeDelete(numericDelete ? numericDeleteValue(value) : value);
          }
          yield record;
        }
      } finally {
        deadline.close();
        streams.delete(streaming);
        await streaming.close();
      }
    },
    async close() {
      for (const deadline of streams.values()) deadline.close();
      await Promise.all([client.close(), ...[...streams.keys()].map(stream => stream.close())]);
    },
  };
}

/** Provisioned warehouses store native ingestion endpoints; reads use their HTTPS endpoint. */
export function clickHouseHttpConfig(input: Record<string, any>): Record<string, any> {
  if (input.provisioned !== true || ["http", "https"].includes(input.protocol)) return input;
  if (input.protocol !== undefined && !["clickhouse", "clickhouse-secure"].includes(input.protocol))
    throw new Error("Unsupported provisioned ClickHouse protocol");
  if (!Array.isArray(input.hosts)) throw new Error("Missing provisioned ClickHouse hosts");
  return {
    ...input,
    protocol: "https",
    hosts: input.hosts.map((host: unknown) => {
      if (typeof host !== "string") throw new Error("Invalid provisioned ClickHouse host");
      const url = new URL(`https://${host}`);
      if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
        throw new Error("Expected a ClickHouse host[:port]");
      return `${url.hostname}:8443`;
    }),
  };
}
