import { ApiError } from "../shared/errors";

/**
 * Firebase Admin's lookups by uid or email never return an empty record: for an account it does not know they reject
 * with `auth/user-not-found`. A null check on the result cannot catch that, so the code is read off the error.
 */
export function isFirebaseUserNotFound(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === "auth/user-not-found";
}

/**
 * Runs a Firebase Admin lookup of a user the caller named (the admin user list can be open while an account is deleted).
 * A missing account is a 404 that says so; any other failure of the SDK is ours and is rethrown to stay a generic 500.
 */
export async function orMissingUser<T>(lookup: () => Promise<T>, externalId: unknown): Promise<T> {
  try {
    return await lookup();
  } catch (e) {
    if (isFirebaseUserNotFound(e)) {
      throw new ApiError(`User ${externalId} does not exist`, { status: 404 });
    }
    throw e;
  }
}
