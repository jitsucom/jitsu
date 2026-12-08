import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-321: a Firebase token (or session cookie) outlives the account it was issued for. The token verifies, then the
// lookup of the account rejects with `auth/user-not-found`. That caller is not authenticated: no user, which the API
// wrapper answers with 401. It must not surface as an exception, which is a 500. Only the SDK is replaced here.
const sdk = vi.hoisted(() => {
  // The Firebase app is created when the module is first used, from the environment at that moment, so the environment
  // has to be in place before the import below, not only before each test.
  vi.stubEnv("FIREBASE_AUTH", JSON.stringify({ admin: {}, client: {} }));
  return { verifyIdToken: vi.fn(), getUser: vi.fn() };
});
vi.mock("firebase-admin", () => ({
  default: {
    credential: { cert: vi.fn() },
    initializeApp: () => ({ auth: () => ({ verifyIdToken: sdk.verifyIdToken, getUser: sdk.getUser }) }),
  },
}));

import { getFirebaseUser } from "../../lib/server/firebase-server";

const request: any = { headers: { authorization: "Bearer a-valid-id-token" }, cookies: {} };
const decoded = {
  uid: "uid-1",
  email: "person@example.test",
  email_verified: true,
  picture: undefined,
  internalId: "internal-1",
  firebase: { sign_in_provider: "google.com" },
};
const sdkError = (code: string) => Object.assign(new Error(`sdk: ${code}`), { code });

beforeEach(() => {
  vi.stubEnv("FIREBASE_AUTH", JSON.stringify({ admin: {}, client: {} }));
  sdk.verifyIdToken.mockReset().mockResolvedValue(decoded);
  sdk.getUser.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("getFirebaseUser", () => {
  it("returns no user for a valid token of an account that was deleted", async () => {
    sdk.getUser.mockRejectedValue(sdkError("auth/user-not-found"));
    await expect(getFirebaseUser(request)).resolves.toBeUndefined();
    // the token verified and the account lookup was reached: "no user" is not an earlier failure in disguise
    expect(sdk.verifyIdToken).toHaveBeenCalledTimes(1);
    expect(sdk.getUser).toHaveBeenCalledWith("uid-1");
  });

  it("still fails loudly when the SDK itself fails, so an outage is not read as a logged-out user", async () => {
    const outage = sdkError("auth/internal-error");
    sdk.getUser.mockRejectedValue(outage);
    await expect(getFirebaseUser(request)).rejects.toBe(outage);
  });

  it("still returns the session user for an account that exists", async () => {
    sdk.getUser.mockResolvedValue({ displayName: "Person" });
    await expect(getFirebaseUser(request)).resolves.toMatchObject({
      name: "Person",
      email: "person@example.test",
      externalId: "uid-1",
      internalId: "internal-1",
      authType: "firebase",
    });
  });
});
