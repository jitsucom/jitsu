import { describe, expect, it } from "vitest";
import { isFirebaseUserNotFound, orMissingUser } from "../../lib/server/firebase-errors";

// firebase-admin rejects for an account it does not know (code `auth/user-not-found`); it never returns an empty record.
const sdkError = (code: string) => Object.assign(new Error(`sdk: ${code}`), { code });

describe("isFirebaseUserNotFound", () => {
  it("is true only for the SDK's missing-user code", () => {
    expect(isFirebaseUserNotFound(sdkError("auth/user-not-found"))).toBe(true);
    for (const other of [
      sdkError("auth/internal-error"),
      sdkError("auth/id-token-expired"),
      new Error("x"),
      "auth/user-not-found",
      null,
      undefined,
      {},
    ]) {
      expect(isFirebaseUserNotFound(other)).toBe(false);
    }
  });
});

describe("orMissingUser", () => {
  it("returns what the lookup returns", async () => {
    await expect(orMissingUser(async () => ({ uid: "u1" }), "u1")).resolves.toEqual({ uid: "u1" });
  });

  it("turns a missing account into a 404 that names the uid", async () => {
    await expect(
      orMissingUser(async () => Promise.reject(sdkError("auth/user-not-found")), "deleted-uid")
    ).rejects.toMatchObject({ status: 404, message: "User deleted-uid does not exist" });
  });

  it("leaves every other failure as it was, so it stays a generic 500", async () => {
    const failure = sdkError("auth/internal-error");
    await expect(orMissingUser(async () => Promise.reject(failure), "u1")).rejects.toBe(failure);
  });
});
