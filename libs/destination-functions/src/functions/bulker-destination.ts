import { FetchResponse, FullContext, JitsuFunction } from "@jitsu/protocols/functions";
import {
  HTTPError,
  RetryError,
  transferAsSnakeCase,
  transferValueAsSnakeCase,
  transfer,
  transferValue,
  TableNameParameter,
  toJitsuClassic,
} from "@jitsu/functions-lib";
import { AnalyticsServerEvent, DataLayoutType } from "@jitsu/protocols/analytics";

import { request, Agent, interceptors } from "undici";
import omit from "lodash/omit";
import { UserRecognitionParameter } from "./user-recognition";
import { int32Hash, parseNumber } from "juava";
import { MetricsMeta } from "@jitsu/core-functions-lib";

const { dns } = interceptors;

const JitsuInternalProperties = [TableNameParameter, UserRecognitionParameter];

const concurrency = parseNumber(process.env.CONCURRENCY, 10);
const bulkerTimeoutMs = 2 * parseNumber(process.env.FETCH_TIMEOUT_MS, 2000);

export function bulkerPartitionParam(ctx: FullContext, event: AnalyticsServerEvent): string {
  let partitionParam = "";
  if (ctx["connectionOptions"]?.multithreading) {
    const threadsCount = ctx["connectionOptions"]?.threadsCount || 2;
    const thread = event.messageId
      ? int32Hash(event.messageId) % threadsCount
      : Math.floor(Math.random() * threadsCount);
    if (thread > 0) {
      partitionParam = `&partition=${thread}`;
    }
  }
  return partitionParam;
}

export const undiciAgent = new Agent({
  connections: concurrency, // Limit concurrent kept-alive connections to not run out of resources
  maxRequestsPerClient: 3000,
  clientTtl: 10000, // Close idle connections after 5 seconds
  headersTimeout: bulkerTimeoutMs,
  connectTimeout: bulkerTimeoutMs,
  bodyTimeout: bulkerTimeoutMs,
}).compose(
  dns({
    maxTTL: 300000, // cache DNS for 5m
    dualStack: false, // k8s is IPv4, skip AAAA lookups
    affinity: 4, // prefer IPv4
  })
);

export type MappedEvent = {
  event: any;
  table: string;
};
export type DataLayoutImpl<T> = (
  event: AnalyticsServerEvent,
  ctx: FullContext<BulkerDestinationConfig>
) => MappedEvent[] | MappedEvent;

export function jitsuLegacy(event: AnalyticsServerEvent, ctx: FullContext<BulkerDestinationConfig>): MappedEvent {
  const flat = toJitsuClassic(event, ctx, true);
  return { event: omit(flat, JitsuInternalProperties), table: event[TableNameParameter] ?? "events" };
}

export function segmentLayout(
  event: AnalyticsServerEvent,
  singleTable: boolean,
  ctx: FullContext<BulkerDestinationConfig>
): MappedEvent[] | MappedEvent {
  let transformed: any;
  //track without properties for segment multi-table layout, because full track event is stored in the table with event name
  let baseTrackFlat: any;
  const keepOriginalNames = !!ctx.props.keepOriginalNames;
  const transferFunc = keepOriginalNames ? transfer : transferAsSnakeCase;
  const transferValueFunc = keepOriginalNames ? transferValue : transferValueAsSnakeCase;
  switch (event.type) {
    case "identify":
      if (singleTable) {
        transformed = {
          context: {
            traits: {},
          },
        };
        transferFunc(transformed.context, event.context, ["groupId", "traits"]);
        transferFunc(transformed.context.traits, event.context?.traits, ["groupId"]);
        transferFunc(transformed.context.traits, event.traits, ["groupId"]);
        transferValueFunc(
          transformed.context,
          "group_id",
          event.context?.groupId || event.traits?.groupId || event.context?.traits?.groupId
        );
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event, ["context", "properties", "traits", "type", ...JitsuInternalProperties]);
      } else {
        transformed = {
          context: {},
        };
        transferFunc(transformed.context, event.context, ["traits"]);
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event.context?.traits);
        transferFunc(transformed, event.traits);
        transferFunc(transformed, event, ["context", "properties", "traits", "type", ...JitsuInternalProperties]);
      }
      break;
    case "group":
      if (singleTable) {
        transformed = {
          context: {
            group: {},
          },
        };
        transferFunc(transformed.context, event.context);
        transferFunc(transformed.context.group, event.traits);
        transferValueFunc(transformed.context, "group_id", event.groupId);
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event, [
          "context",
          "properties",
          "traits",
          "type",
          "groupId",
          ...JitsuInternalProperties,
        ]);
      } else {
        transformed = {
          context: {},
        };
        transferFunc(transformed.context, event.context, ["traits"]);
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event.traits);
        transferFunc(transformed, event, ["context", "properties", "traits", "type", ...JitsuInternalProperties]);
      }
      break;
    case "track":
      if (singleTable) {
        transformed = {
          context: {
            traits: {},
          },
        };
        transferFunc(transformed.context, event.context, ["groupId", "traits"]);
        transferFunc(transformed.context.traits, event.context?.traits, ["groupId"]);
        transferFunc(transformed.context.traits, event.properties?.traits, ["groupId"]);
        transferValueFunc(transformed.context, "group_id", event.context?.groupId || event.context?.traits?.groupId);
        transferFunc(transformed, event.properties, ["traits"]);
        transferFunc(transformed, event, ["context", "properties", "type", ...JitsuInternalProperties]);
      } else {
        baseTrackFlat = {};
        transferFunc(baseTrackFlat, event, ["properties", "type", ...JitsuInternalProperties]);
        transformed = {};
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event, ["properties", "type", ...JitsuInternalProperties]);
      }
      break;
    default:
      if (singleTable) {
        transformed = {
          context: {
            traits: {},
          },
        };
        transferFunc(transformed.context, event.context, ["groupId", "traits"]);
        transferFunc(transformed.context.traits, event.context?.traits, ["groupId"]);
        transferValueFunc(transformed.context, "group_id", event.context?.groupId || event.context?.traits?.groupId);
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event, ["context", "properties", ...JitsuInternalProperties]);
      } else {
        transformed = {};
        transferFunc(transformed, event.properties);
        transferFunc(transformed, event, ["properties", ...JitsuInternalProperties]);
      }
  }
  if (event[TableNameParameter]) {
    transformed.type = event.type;
    return { event: transformed, table: event[TableNameParameter] };
  }
  if (singleTable) {
    transformed.type = event.type;
    return { event: transformed, table: "events" };
  } else {
    if (event.type === "track" && event.event) {
      return [
        { event: baseTrackFlat, table: "tracks" },
        { event: transformed, table: event.event },
      ];
    } else {
      return { event: transformed, table: plural(event.type) };
    }
  }
}

export function plural(s: string) {
  switch (s) {
    case "identify":
      return "identifies";
    case "page":
      return "pages";
    case "track":
      return "tracks";
    case "group":
      return "groups";
    default:
      return s;
  }
}

// bulker's warehouse-agnostic JSON data type: numeric value 6 of the DataType enum
// (bulker/bulkerlib/types/datatype.go: UNKNOWN=0, BOOL=1, INT64=2, FLOAT64=3, STRING=4,
// TIMESTAMP=5, JSON=6). SchemaField.Type has no string form over the wire - it is
// serialized as the enum's int value.
export const BULKER_JSON_DATA_TYPE = 6;

// Declaring `context_headers` in the stream `schema` option makes bulker keep the nested
// context.headers object as a single column of the warehouse-native JSON type (jsonb /
// SUPER / JSON / string) instead of flattening it into one column per header name -
// header names are client-controlled, so flattening would create unbounded columns.
// Applied only when the event actually carries a context.headers object, so connections
// that never see headers don't get an eagerly created column (in batch mode schema
// columns are added to the table even without data). Never applied for jitsu-legacy,
// which doesn't carry context.headers.
export function withContextHeadersSchema(streamOptions: any, dataLayout: DataLayoutType, event: any): any {
  const contextHeaders = event?.context?.headers;
  if (
    dataLayout === "jitsu-legacy" ||
    typeof contextHeaders !== "object" ||
    contextHeaders === null ||
    Array.isArray(contextHeaders)
  ) {
    return streamOptions;
  }
  // streamOptions is untyped user config. bulker also accepts `schema` as a JSON string -
  // don't merge into anything that isn't a plain object (spreading a string would explode
  // it into character keys), and don't touch a malformed schema.fields
  const schema = streamOptions?.schema;
  if (typeof schema !== "undefined" && (typeof schema !== "object" || schema === null || Array.isArray(schema))) {
    return streamOptions;
  }
  const rawFields = schema?.fields;
  if (typeof rawFields !== "undefined" && !Array.isArray(rawFields)) {
    return streamOptions;
  }
  const fields = rawFields ?? [];
  if (fields.some(f => f?.name === "context_headers")) {
    return streamOptions;
  }
  return {
    ...streamOptions,
    schema: {
      ...schema,
      fields: [...fields, { name: "context_headers", type: BULKER_JSON_DATA_TYPE }],
    },
  };
}

export const dataLayouts: Record<DataLayoutType, DataLayoutImpl<any>> = {
  segment: (event, ctx) => segmentLayout(event, false, ctx),
  "segment-single-table": (event, ctx) => segmentLayout(event, true, ctx),
  "jitsu-legacy": jitsuLegacy,
  passthrough: event => ({ event: omit(event, JitsuInternalProperties), table: event[TableNameParameter] ?? "events" }),
};

export type BulkerDestinationConfig = {
  bulkerEndpoint: string;
  destinationId: string;
  authToken: string;
  dataLayout?: DataLayoutType;
  keepOriginalNames?: boolean;
  streamOptions?: any;
};

const BulkerDestination: JitsuFunction<AnalyticsServerEvent, BulkerDestinationConfig> = async (event, ctx) => {
  const { bulkerEndpoint, destinationId, authToken, dataLayout = "segment-single-table", streamOptions } = ctx.props;
  try {
    const metricsMeta: Omit<MetricsMeta, "messageId"> = {
      workspaceId: ctx.workspace.id,
      streamId: ctx.source.id,
      destinationId: ctx.destination.id,
      connectionId: ctx.connection.id,
      functionId: "builtin.destination.bulker",
    };
    let adjustedEvent = event;
    const clientIds = event.context?.clientIds;
    const ga4 = clientIds?.ga4;
    if (ga4) {
      if (ga4.sessionIds) {
        ga4.sessionIds = JSON.stringify(ga4.sessionIds);
      } else {
        const oldSessions = ga4["sessions"];
        if (oldSessions) {
          ga4.sessionIds = JSON.stringify(oldSessions);
          delete ga4["sessions"];
        }
      }
    }
    const effectiveStreamOptions = withContextHeadersSchema(streamOptions, dataLayout, adjustedEvent);
    const events = dataLayouts[dataLayout](adjustedEvent, ctx);
    for (const { event, table } of Array.isArray(events) ? events : [events]) {
      const payload = JSON.stringify(event);
      if (payload.length > 1000000) {
        throw new Error(
          `Max allowed size is 1 000 000 bytes. Event size is: ${payload.length} bytes: \n${payload.substring(
            0,
            256
          )}...`
        );
      }
      const headers = { Authorization: `Bearer ${authToken}`, metricsMeta: JSON.stringify(metricsMeta) };
      if (effectiveStreamOptions && Object.keys(effectiveStreamOptions).length > 0) {
        headers["streamOptions"] = JSON.stringify(effectiveStreamOptions);
      }
      let res: Awaited<ReturnType<typeof request>> | undefined;
      try {
        res = await request(
          `${bulkerEndpoint}/post/${destinationId}?tableName=${encodeURIComponent(table)}${bulkerPartitionParam(
            ctx,
            event
          )}`,
          {
            method: "POST",
            headers,
            body: payload,
            bodyTimeout: bulkerTimeoutMs,
            headersTimeout: bulkerTimeoutMs,
            dispatcher: undiciAgent,
          }
        );
        if (res.statusCode != 200) {
          throw new HTTPError(`HTTP Error: ${res.statusCode}`, res.statusCode, await res.body.text());
        } else {
          ctx.log.debug(`HTTP Status: ${res.statusCode} Response: ${await res.body.text()}`);
        }
      } finally {
        if (res?.body && !res.body.destroyed) {
          res.body.destroy();
        }
      }
    }
    return event;
  } catch (e: any) {
    throw new RetryError(e);
  }
};

export async function bulkerFetch(url: string, body: string, headers?: Record<string, string>): Promise<FetchResponse> {
  let res: Awaited<ReturnType<typeof request>> | undefined;
  try {
    res = await request(url, {
      method: "POST",
      headers,
      body,
      bodyTimeout: bulkerTimeoutMs,
      headersTimeout: bulkerTimeoutMs,
      dispatcher: undiciAgent,
    });
    const responseText = await res.body.text();
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      statusText: `${res.statusCode}`,
      text: async () => responseText,
      json: async () => JSON.parse(responseText),
    } as FetchResponse;
  } finally {
    if (res?.body && !res.body.destroyed) {
      res.body.destroy();
    }
  }
}

BulkerDestination.displayName = "Bulker Destination";

BulkerDestination.description =
  "Synthetic destination to send data to Bulker, jitsu sub-system for storing data in databases";

export default BulkerDestination;
