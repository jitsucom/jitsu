import { ApiResponseError } from "juava";

/**
 * The error shown under "Show details" lists the request that failed, and the answer of the server. For the observability
 * exports that request holds the header values the user has just typed, and a save that fails the schema is answered with the
 * body it was sent (`response.body`), so the error is shown without either.
 *
 * `request` is left undefined and not `{}`: the error panel shows a "Request" section for any value that is not empty-ish, and
 * an empty object still counts.
 */
export function withoutRequest(e: any): any {
  if (!(e instanceof ApiResponseError)) return e;
  // `rpc` leaves the response undefined for a plain-text error (a gateway 502). It stays undefined: the panel shows a Response
  // section for any truthy value, and an empty object would show one that holds only `{}`.
  let response: unknown = e.response;
  if (e.response && typeof e.response === "object") {
    const { body: _sentBody, ...rest } = e.response as Record<string, unknown>;
    response = rest;
  }
  return Object.assign(new ApiResponseError(e.message, response as object, {}), { request: undefined });
}
