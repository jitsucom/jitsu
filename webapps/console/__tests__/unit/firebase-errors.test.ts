import { describe, expect, it } from "vitest";
import admin from "firebase-admin";
import { isFirebaseInvalidUid, isFirebaseUserNotFound, orMissingUser } from "../../lib/server/firebase-errors";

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

describe("isFirebaseInvalidUid", () => {
  it("is true only for the SDK's invalid-uid code", () => {
    expect(isFirebaseInvalidUid(sdkError("auth/invalid-uid"))).toBe(true);
    for (const other of [
      sdkError("auth/user-not-found"),
      sdkError("auth/internal-error"),
      new Error("x"),
      "auth/invalid-uid",
      null,
      undefined,
    ]) {
      expect(isFirebaseInvalidUid(other)).toBe(false);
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

  it("turns an id that cannot name an account into a 400 that says what an id is", async () => {
    await expect(
      orMissingUser(async () => Promise.reject(sdkError("auth/invalid-uid")), "z".repeat(200))
    ).rejects.toMatchObject({
      status: 400,
      message: "User id must be a non-empty string of at most 128 characters",
    });
  });

  it("does not repeat the rejected id in the 400", async () => {
    const error: any = await orMissingUser(
      async () => Promise.reject(sdkError("auth/invalid-uid")),
      "SUBMITTED-ID-VALUE"
    ).catch(e => e);
    expect(error.message).not.toContain("SUBMITTED-ID-VALUE");
  });
});

// What the SDK really rejects with, not what this file assumes: Firebase Admin checks a uid before it makes any request,
// so these run with no credentials and no network.
describe("orMissingUser with the real Firebase Admin SDK", () => {
  const auth = admin.initializeApp({ projectId: "demo-no-network" }, "jitsu-321-firebase-errors").auth();

  it.each([
    ["over 128 characters", "z".repeat(129)],
    ["empty", ""],
    ["an array, as a repeated query parameter arrives", ["a", "b"]],
  ])("answers 400 for a uid that is %s", async (_name, uid) => {
    await expect(orMissingUser(() => auth.getUser(uid as string), uid)).rejects.toMatchObject({
      status: 400,
      message: "User id must be a non-empty string of at most 128 characters",
    });
  });
});
