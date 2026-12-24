import { getErrorMessage } from "./error";

export function tryJson(res: any) {
  if (typeof res === "string") {
    try {
      return JSON.parse(res);
    } catch (e) {
      return res;
    }
  }
  return res;
}

async function parseJsonResponse(result: Response, method: string, url: string) {
  const text = await result.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    const message = `Error parsing JSON (len=${text.length}) from ${method} ${url}: ${getErrorMessage(e)}`;
    // Log a short prefix only: the body can be large and can carry upstream content.
    console.log(`${message}. Response starts with:`, text.slice(0, 500));
    throw new Error(`${message}. See console for the start of the response.`);
  }
}

export function urlWithQueryString(url: string, query: Record<string, any>, opts: { filterUndefined?: boolean } = {}) {
  return `${url}?${Object.entries(query)
    .filter(([, v]) => (opts.filterUndefined ? v !== undefined : true))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&")}`;
}

function notEmpty(param): boolean {
  return param !== undefined && param !== null && Object.keys(param).length > 0;
}

export class ApiResponseError extends Error {
  public response: object;
  public request: object;
  /** The HTTP status of the response, when the error comes from one. Lets a caller tell "not found" from "unavailable". */
  public status?: number;

  constructor(message: string, response: object, request: object, status?: number) {
    super(message);
    this.response = response;
    this.request = request;
    this.status = status;
  }
}

export type RpcParams<Query = Record<string, any>, Payload = any> = Omit<RequestInit, "method" | "body"> & {
  method?: string;
  body?: Payload;
  query?: Query;
};

type FetchType = typeof fetch;

export interface RpcFunc<Result = any, Query = Record<string, any>, Payload = any> {
  (url: string, params?: RpcParams<Query, Payload>): Promise<Result>;

  useFetch(fetchImpl: FetchType);
}

function extractString(obj: any): string | undefined {
  return typeof obj === "string" ? obj : undefined;
}

export const rpc: RpcFunc = async (url, { body, ...rest } = {}) => {
  const urlWithQuery = notEmpty(rest?.query) ? urlWithQueryString(url, rest?.query || {}) : url;

  const method = rest.method || (body ? "POST" : "GET");
  let result: Response;
  // `rest` is spread first: it may carry `method: undefined` (callers passing
  // through an optional method), which must not clobber the inferred method.
  // A JSON body needs an explicit application/json content type — fetch()
  // defaults string bodies to text/plain, which servers won't JSON-parse.
  // Headers are normalized through the Headers class so callers passing a
  // Headers instance or a tuple array keep their entries too.
  let headers = rest.headers;
  if (body) {
    const normalized = new Headers(rest.headers ?? {});
    if (!normalized.has("content-type")) {
      normalized.set("content-type", "application/json");
    }
    headers = normalized;
  }
  const requestParams = {
    ...rest,
    method: method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  };
  const fetchImpl = getFetch();
  try {
    result = await fetchImpl(urlWithQuery, requestParams);
  } catch (e) {
    throw new Error(`Error calling ${method} ${url}: ${getErrorMessage(e)}`);
  }

  const getErrorText = async (result: Response) => {
    try {
      return await result.text();
    } catch (e) {
      return "Unknown error";
    }
  };

  if (!result.ok) {
    let errorText = await getErrorText(result);
    const errorJson = tryJson(errorText);
    const defaultErrorMessage = `Error ${result.status} on ${method} ${url}`;
    console.error(defaultErrorMessage, errorJson);

    //Try to extract meaningful error message from response. We don't need to include a full message since it will be visible
    //in the logs. On the other hand, error message could be displayed in UI
    const errorMessage =
      extractString(errorJson.message) ||
      extractString(errorJson.error) ||
      extractString(errorJson.error?.error) ||
      `${result.status} ${result.statusText}`;
    throw new ApiResponseError(
      errorMessage,
      typeof errorJson === "string" ? undefined : errorJson,
      {
        url: urlWithQuery,
        ...requestParams,
        body: body || undefined,
      },
      result.status
    );
  }
  if ((result.headers.get("Content-Type") ?? "").startsWith("application/json")) {
    return await parseJsonResponse(result, method, url);
  } else if ((result.headers.get("Content-Type") ?? "").startsWith("application/x-ndjson")) {
    const text = await result.text();
    return text
      .split("\n")
      .filter(line => line.length > 0)
      .map(line => {
        try {
          return JSON.parse(line);
        } catch (e) {
          console.error(`Error parsing JSON line from ${method} ${url}: ${getErrorMessage(e)}`);
          return undefined;
        }
      });
  } else {
    return await result.text();
  }
};
let rpcFetchImpl: FetchType | undefined;

rpc.useFetch = impl => {
  rpcFetchImpl = impl;
};

function getFetch() {
  if (rpcFetchImpl) {
    return rpcFetchImpl;
  } else if (global.fetch) {
    return global.fetch;
  } else {
    throw new Error("No fetch implementation found. Use rpc.useFetch() to set one.");
  }
}
