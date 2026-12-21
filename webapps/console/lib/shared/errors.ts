export const SYNC_SETUP_RESTRICTED = "sync_setup_restricted";
export const PLAN_VERIFICATION_FAILED = "plan_verification_failed";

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
 * Code of the 401 that tells the browser its Firebase session was revoked (a sign-out on another device, a disabled account):
 * it should sign out locally and show the sign-in page, not an error screen.
 */
export const SESSION_REVOKED = "session_revoked";

/** True for the error `rpc` throws when the server answered with the SESSION_REVOKED code. */
export function isSessionRevokedError(e: unknown): boolean {
  return (e as { response?: { code?: unknown } } | undefined)?.response?.code === SESSION_REVOKED;
}
