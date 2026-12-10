import { ApiError } from "../shared/errors";

/**
 * Firebase Admin's lookups by uid or email never return an empty record: for an account it does not know they reject
 * with `auth/user-not-found`. A null check on the result cannot catch that, so the code is read off the error.
 */
export function isFirebaseUserNotFound(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === "auth/user-not-found";
}

/**
 * Before it asks Firebase anything, the Admin SDK checks that a uid is a string of 1 to 128 characters and rejects with
 * `auth/invalid-uid` if it is not.
 */
export function isFirebaseInvalidUid(e: unknown): boolean {
  return (e as { code?: unknown } | null | undefined)?.code === "auth/invalid-uid";
}

/**
 * Runs a Firebase Admin lookup of a user the caller named (the admin user list can be open while an account is deleted).
 * Both ways the caller can be wrong are theirs to hear about: an account that is gone is a 404 that says so, and an id
 * that cannot name an account at all (empty, over 128 characters, the array a repeated query parameter makes) is a 400.
 * Any other failure of the SDK is ours and is rethrown to stay a generic 500.
 */
export async function orMissingUser<T>(lookup: () => Promise<T>, externalId: unknown): Promise<T> {
  try {
    return await lookup();
  } catch (e) {
    if (isFirebaseUserNotFound(e)) {
      throw new ApiError(`User ${externalId} does not exist`, { status: 404 });
    }
    if (isFirebaseInvalidUid(e)) {
      throw new ApiError("User id must be a non-empty string of at most 128 characters", { status: 400 });
    }
    throw e;
  }
}
