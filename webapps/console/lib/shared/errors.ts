export class ApiError extends Error {
  status: number;
  responseObject: object;

  /**
   * `status` and `responseObject` both used to be positional objects, so passing
   * the status in the payload slot — `new ApiError(msg, { status: 403 })` — type
   * checked fine but silently answered 500 and leaked `status` into the response
   * body. Eleven call sites had it wrong. Keep them in one options bag so the
   * compiler can tell the two apart.
   */
  constructor(message: string, opts: { status?: number; responseObject?: object } = {}) {
    super(message);
    this.status = opts.status ?? 500;
    this.responseObject = opts.responseObject ?? {};
  }
}

/**
 * `requireDefined` for a lookup that may come back empty because the caller asked for something that is not there:
 * a workspace, a destination, an export. That is a 404 with the message the caller reads, not an unexpected failure,
 * which a production response would otherwise reduce to a generic 500.
 */
export function requireFound<T>(value: T | undefined | null, message: string): T {
  if (value === undefined || value === null) {
    throw new ApiError(message, { status: 404 });
  }
  return value;
}

/**
 * Code of the 401 that tells the browser its Firebase session was revoked (a sign-out on another device, a disabled account):
 * it should sign out locally and show the sign-in page, not an error screen.
 */
export const SESSION_REVOKED = "session_revoked";

/** True for the error `rpc` throws when the server answered with the SESSION_REVOKED code. */
export function isSessionRevokedError(e: unknown): boolean {
  return (e as { response?: { code?: unknown } } | undefined)?.response?.code === SESSION_REVOKED;
}
