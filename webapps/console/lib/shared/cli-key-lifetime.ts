import { ApiError } from "./errors";

// A CLI key is a bearer secret stored on a developer machine, so it always expires. Every path that writes one
// (issuing it, creating a key of this type through the keys API, editing its expiry) goes through this rule, and the
// key editor uses the same limit. Shared, so it can be imported by the page as well as the API.
export const CLI_KEY_TYPE = "cli";
export const CLI_KEY_MAX_LIFETIME_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The latest expiry a CLI key created at `createdAt` may have: exactly CLI_KEY_MAX_LIFETIME_DAYS × 24 hours later.
 * Elapsed time, not calendar days in the server's timezone, so every server gives the same answer.
 */
export function cliKeyExpiryLimit(createdAt: Date): Date {
  return new Date(createdAt.getTime() + CLI_KEY_MAX_LIFETIME_DAYS * DAY_MS);
}

/**
 * Rejects an expiry a CLI key may not have: none, or later than CLI_KEY_MAX_LIFETIME_DAYS after it was created.
 * Shortening is allowed. Keys of other types are not limited here.
 */
export function assertCliKeyExpiry(
  type: string | null | undefined,
  createdAt: Date,
  expiresAt: Date | null | undefined
) {
  if (type !== CLI_KEY_TYPE) {
    return;
  }
  if (!expiresAt) {
    throw new ApiError(`A CLI key must expire, at most ${CLI_KEY_MAX_LIFETIME_DAYS} days after it was created`, {
      status: 400,
    });
  }
  const limit = cliKeyExpiryLimit(createdAt);
  if (expiresAt.getTime() > limit.getTime()) {
    throw new ApiError(
      `A CLI key can expire at most ${CLI_KEY_MAX_LIFETIME_DAYS} days after it was created (${limit.toISOString()})`,
      { status: 400 }
    );
  }
}
