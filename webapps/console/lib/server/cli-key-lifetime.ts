import { ApiError } from "../shared/errors";

// A CLI key is a bearer secret stored on a developer machine, so it always expires. Every path that writes one
// (issuing it, creating a key of this type through the keys API, editing its expiry) goes through this rule.
export const CLI_KEY_TYPE = "cli";
export const CLI_KEY_MAX_LIFETIME_DAYS = 90;

/** The latest expiry a CLI key created at `createdAt` may have. */
export function cliKeyExpiryLimit(createdAt: Date): Date {
  const limit = new Date(createdAt);
  limit.setDate(limit.getDate() + CLI_KEY_MAX_LIFETIME_DAYS);
  return limit;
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
