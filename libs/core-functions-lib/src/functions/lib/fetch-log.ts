// JITSU-416: what a function's outgoing HTTP call may leave in the logs.
//
// Function fetch logs are stored in ClickHouse (events_log) and shown to the customer. The URL (path and query),
// request headers and bodies, the response body and network error texts can all carry destination credentials, so
// none of them is logged: an entry keeps only the host, method, status, sizes, elapsed time and an error category.
//
// This file has no imports on purpose: the permission-less Deno workspace worker bundles it too.

export type FetchErrorCategory = "timeout" | "blocked" | "throttled" | "invalid-url" | "network";

export type HttpRequestLogEntry = {
  type: "http-request";
  functionId?: string;
  functionType?: string;
  host: string;
  method: string;
  status?: number;
  requestBytes?: number;
  responseBytes?: number;
  elapsedMs?: number;
  error?: FetchErrorCategory;
};

const UNKNOWN_HOST = "?";
const errorCategories: FetchErrorCategory[] = ["timeout", "blocked", "throttled", "invalid-url", "network"];

/** The host (with port) of a URL, never its credentials, path, query or fragment. */
export function fetchLogHost(url: unknown): string {
  if (typeof url !== "string") {
    return UNKNOWN_HOST;
  }
  try {
    return new URL(url).host || UNKNOWN_HOST;
  } catch {
    return UNKNOWN_HOST;
  }
}

/** Byte length of a fetch body, or undefined if it can't be measured without reading it. */
export function fetchBodySize(body: unknown): number | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string") {
    return new TextEncoder().encode(body).length;
  }
  if (typeof (body as any).byteLength === "number") {
    return (body as any).byteLength;
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString()).length;
  }
  return undefined;
}

/** A fixed category for a fetch error: the error's own text can quote the host's reply or the full URL. */
export function fetchErrorCategory(err: any): FetchErrorCategory {
  // first: the throttle error's own message mentions the "timeout rate"
  if (err?.name === "ThrottleError") {
    return "throttled";
  }
  if (err?.name === "TimeoutError" || err?.name === "AbortError" || /timeout/i.test(String(err?.message ?? ""))) {
    return "timeout";
  }
  if (err?.code === "EBLOCKED" || err?.cause?.code === "EBLOCKED") {
    return "blocked";
  }
  if (err?.code === "ERR_INVALID_URL" || (err instanceof TypeError && /invalid url/i.test(err.message))) {
    return "invalid-url";
  }
  return "network";
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function stringOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

// a host name or IP literal with an optional port: no credentials, path, query or spaces
const HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
// an HTTP method token, e.g. GET or M-SEARCH
const METHOD = /^[A-Za-z][A-Za-z-]{0,23}$/;

function sanitizeHost(host: unknown, url: unknown): string {
  if (typeof host === "string" && host) {
    // a plain host is kept as given: parsing it as an http URL would drop a port such as :80 of an https destination
    return HOST.test(host) ? host.toLowerCase() : fetchLogHost(`http://${host}`);
  }
  return fetchLogHost(url);
}

/**
 * Keeps only the allowed fields of an http-request log entry. Used where entries are made and again where entries
 * from another process (functions server, worker) are written, so an entry in the old shape (url, body, headers,
 * response, event, error text) is reduced before it is stored.
 */
export function sanitizeHttpRequestLog(entry: Record<string, any>): HttpRequestLogEntry {
  const result: HttpRequestLogEntry = {
    type: "http-request",
    functionId: stringOrUndefined(entry?.functionId),
    functionType: stringOrUndefined(entry?.functionType),
    host: sanitizeHost(entry?.host, entry?.url),
    method: typeof entry?.method === "string" && METHOD.test(entry.method) ? entry.method.toUpperCase() : "GET",
    status: numberOrUndefined(entry?.status),
    requestBytes: numberOrUndefined(entry?.requestBytes),
    responseBytes: numberOrUndefined(entry?.responseBytes),
    elapsedMs: numberOrUndefined(entry?.elapsedMs),
  };
  if (entry?.error !== undefined && entry?.error !== null) {
    result.error = errorCategories.includes(entry.error) ? entry.error : "network";
  }
  for (const k of Object.keys(result) as (keyof HttpRequestLogEntry)[]) {
    if (result[k] === undefined) {
      delete result[k];
    }
  }
  return result;
}
