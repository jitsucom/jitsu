import { randomUUID } from "crypto";
import { getRequestContext } from "./request-context";
import { getServerEnv } from "./serverEnv";

/**
 * What a caller learns about an unexpected failure. A production response says that something went wrong and gives a
 * reference to quote; the message, the stack and the paths stay in the server log under the same reference.
 */
export type UnexpectedErrorBody = {
  error: "internal_error";
  message: string;
  requestId: string;
};

/**
 * Stacks and raw exception messages are for the server log. Development and tests keep them in the response, because
 * the log is not always in front of the person debugging.
 */
export function hidesErrorDetails(): boolean {
  try {
    return getServerEnv().NODE_ENV === "production";
  } catch {
    // An error handler must not fail on the way to answering: when the environment cannot be read, hide the details.
    return true;
  }
}

const SAFE_REFERENCE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The reference a caller can quote. It is the id the request carries in its log lines (`request_id`, taken from the
 * nginx `X-Request-ID`, JITSU-104), so the log search is exact. That header is the caller's own text, so it is echoed
 * only when it looks like an id; anything else gets a fresh one. The caller logs the reference it returns.
 */
export function errorReference(): string {
  const requestId = getRequestContext()?.request_id;
  return requestId && SAFE_REFERENCE.test(requestId) ? requestId : randomUUID();
}

export function unexpectedErrorBody(reference: string): UnexpectedErrorBody {
  return {
    error: "internal_error",
    message: `Internal server error. Reference: ${reference}`,
    requestId: reference,
  };
}

/**
 * For handlers that write their own responses. The caller logs the failure with `reference` and sends `body`:
 * the generic body in production, `devBody` (whatever the handler used to send) elsewhere.
 */
export function unexpectedFailure<T>(devBody: T): { reference: string; body: UnexpectedErrorBody | T } {
  const reference = errorReference();
  return { reference, body: hidesErrorDetails() ? unexpectedErrorBody(reference) : devBody };
}
