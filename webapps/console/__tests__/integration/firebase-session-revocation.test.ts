import { beforeEach, describe, expect, it, vi } from "vitest";
import { seedWorkspace } from "./support/harness";
import { db } from "../../lib/server/db";

// JITSU-297: a Firebase session that was revoked at logout, or whose account is disabled, is refused by the real route
// wrapper on a route that never passed the old revocation flag. Only the Firebase Admin SDK boundary is faked; the route,
// getUser, getFirebaseUser and the database are real.
const fb = vi.hoisted(() => {
  // the Firebase service is created when firebase-server is imported, so the setting has to exist before that
  vi.stubEnv("FIREBASE_AUTH", JSON.stringify({ admin: { project_id: "test" }, client: {} }));
  return { verifySessionCookie: vi.fn(), verifyIdToken: vi.fn(), getUser: vi.fn(), revokeRefreshTokens: vi.fn() };
});
vi.mock("firebase-admin", () => ({
  default: {
    initializeApp: () => ({ auth: () => fb }),
    credential: { cert: (options: unknown) => options },
  },
}));

import workspaceRoute from "../../pages/api/workspace/index";
import meRoute from "../../pages/api/me";
import revokeSessionRoute from "../../pages/api/fb-auth/revoke-session";
import { api as clearDeadSessionApi } from "../../pages/api/fb-auth/clear-dead-session";

const NOW_S = Math.floor(Date.now() / 1000);
const iso = (seconds: number) => new Date(seconds * 1000).toUTCString();

async function call(handler: any, cookie: string | undefined, headers: Record<string, string> = {}) {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, any>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: any) {
      this.body = b;
      return this;
    },
    send(b: any) {
      this.body = b;
      return this;
    },
    setHeader(k: string, v: any) {
      this.headers[k] = v;
    },
    getHeader(k: string) {
      return this.headers[k];
    },
    end() {},
  };
  const req: any = {
    method: "GET",
    url: "/api/workspace",
    headers: { host: "localhost", ...headers },
    query: {},
    cookies: cookie ? { "jitsu-auth": cookie } : {},
  };
  await handler(req, res);
  return res;
}

async function sessionOf(
  seeded: Awaited<ReturnType<typeof seedWorkspace>>,
  record: Record<string, unknown>,
  claims: Record<string, unknown> = {}
) {
  fb.verifySessionCookie.mockResolvedValue({
    uid: seeded.user.externalId,
    email: seeded.user.email,
    email_verified: true,
    auth_time: NOW_S - 3600,
    internalId: seeded.user.internalId,
    firebase: { sign_in_provider: "google.com" },
    ...claims,
  });
  fb.getUser.mockResolvedValue({ uid: seeded.user.externalId, displayName: "User", disabled: false, ...record });
}

beforeEach(() => {
  vi.stubEnv("FIREBASE_AUTH", JSON.stringify({ admin: { project_id: "test" }, client: {} }));
  Object.values(fb).forEach(mock => mock.mockReset());
});

describe("a Firebase session on an ordinary authenticated route", () => {
  it("is served while it is valid", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, { tokensValidAfterTime: iso(NOW_S - 7200) });
    const res = await call(workspaceRoute, "cookie");
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain(seeded.workspace.id);
    // one user lookup per request: the revocation rule reuses the record that is fetched anyway
    expect(fb.getUser).toHaveBeenCalledTimes(1);
  });

  it("is refused with 401 after the account's tokens were revoked at sign-out", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, { tokensValidAfterTime: iso(NOW_S - 600) });
    const res = await call(workspaceRoute, "cookie");
    expect(res.statusCode).toBe(401);
    expect(JSON.stringify(res.body ?? "")).not.toContain(seeded.workspace.id);
  });

  it("answers /api/me with 'not signed in', not an error, for a cookie of a deleted account", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {});
    fb.getUser.mockRejectedValue(Object.assign(new Error("There is no user record"), { code: "auth/user-not-found" }));
    const res = await call(meRoute, "cookie");
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ auth: false });
  });

  // At the merge base /api/me passed the revocation flag to the SDK, which swallowed a failed lookup and answered "not signed in".
  // Callers of this endpoint are other apps, so it keeps answering that way instead of throwing an unhandled 500.
  it("answers /api/me with 'not signed in' when the Firebase lookup fails for another reason", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {});
    fb.getUser.mockRejectedValue(Object.assign(new Error("backend unavailable"), { code: "auth/internal-error" }));
    const res = await call(meRoute, "cookie");
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ auth: false });
  });

  // Firebase Admin reports transport failures of the account lookup with an "app/..." code, not "auth/...": the fallback follows the
  // lookup that failed, not the spelling of the error code.
  it.each(["app/network-timeout", "app/network-error"])(
    "answers /api/me with 'not signed in' when the Firebase lookup fails with %s",
    async code => {
      const seeded = await seedWorkspace();
      await sessionOf(seeded, {});
      fb.getUser.mockRejectedValue(Object.assign(new Error("lookup failed"), { code }));
      const res = await call(meRoute, "cookie");
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ auth: false });
    }
  );

  // The fallback above is for the Firebase lookup only: an API key is resolved through the database, and an outage there must
  // stay an error, so that a caller can tell it from a signed-out user.
  it("does not turn a database failure while resolving an API key into 'not signed in' on /api/me", async () => {
    const findUnique = vi
      .spyOn(db.prisma().userApiToken, "findUnique")
      .mockRejectedValue(Object.assign(new Error("Can't reach database server"), { code: "P1001" }));
    try {
      await expect(call(meRoute, undefined, { authorization: "Bearer some-key:some-secret" })).rejects.toThrow(
        "Can't reach database server"
      );
    } finally {
      findUnique.mockRestore();
    }
  });

  it("is refused with 401 once the account is disabled", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, { disabled: true });
    expect((await call(workspaceRoute, "cookie")).statusCode).toBe(401);
  });
});

// Logout ends every session of the account: revokeRefreshTokens is per account, not per browser. An admin "become" session is
// signed in as the customer, with an `impersonatedBy` claim, and the only way out of it is this logout. It must end the
// admin's browser session and leave the customer's own sessions alone.
describe("logging out through /api/fb-auth/revoke-session", () => {
  it("revokes the account's sessions for an ordinary session", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, { tokensValidAfterTime: iso(NOW_S - 7200) });
    const res = await call(revokeSessionRoute, "cookie");
    expect(res.statusCode).toBe(200);
    expect(fb.revokeRefreshTokens).toHaveBeenCalledTimes(1);
    expect(fb.revokeRefreshTokens).toHaveBeenCalledWith(seeded.user.externalId);
  });

  it("does not revoke the customer's sessions when an admin logs out of a 'become' session, and still clears this browser's cookie", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(
      seeded,
      { tokensValidAfterTime: iso(NOW_S - 7200) },
      { impersonatedBy: "admin-internal-id", auth_time: NOW_S - 600 }
    );
    const res = await call(revokeSessionRoute, "cookie");
    expect(res.statusCode).toBe(200);
    expect(fb.revokeRefreshTokens).not.toHaveBeenCalled();
    const cookies = ([] as string[]).concat(res.headers["Set-Cookie"] ?? []);
    expect(cookies.some(c => c.startsWith("jitsu-auth=;") && /Max-Age=0/i.test(c))).toBe(true);
  });
});

// A "become" session lasts one hour from its sign-in. create-session caps the cookie it mints, but a cookie or ID token that
// outlives that (a refresh token mints new ID tokens, and an ID token is accepted as a bearer token) must not keep working,
// now that logging out of the session no longer revokes the account's tokens.
describe("an admin 'become' session on an ordinary authenticated route", () => {
  it("is served within its first hour", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {}, { impersonatedBy: "admin-internal-id", auth_time: NOW_S - 1800 });
    expect((await call(workspaceRoute, "cookie")).statusCode).toBe(200);
  });

  it("is refused with 401 once its hour is over, whatever the token's own expiry", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {}, { impersonatedBy: "admin-internal-id", auth_time: NOW_S - 3700 });
    const res = await call(workspaceRoute, "cookie");
    expect(res.statusCode).toBe(401);
    expect(JSON.stringify(res.body ?? "")).not.toContain(seeded.workspace.id);
  });

  it("is refused when auth_time is missing, as create-session does", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {}, { impersonatedBy: "admin-internal-id", auth_time: undefined });
    expect((await call(workspaceRoute, "cookie")).statusCode).toBe(401);
  });

  it("does not limit an ordinary session of the same account", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {}, { auth_time: NOW_S - 86400 });
    expect((await call(workspaceRoute, "cookie")).statusCode).toBe(200);
  });
});

// After a session was rejected as revoked, the browser signs out locally and asks this route to clear its auth cookie, which
// script cannot reach (httpOnly). A Set-Cookie delete cannot be made conditional, so the decision is made here, on the cookie
// this very request carries: a cookie that is still good (another tab has just signed in and set a fresh one) is left alone.
async function clearDeadSession(cookie: string | undefined) {
  const headers: Record<string, any> = {};
  const res: any = { setHeader: (k: string, v: any) => (headers[k] = v) };
  const req: any = {
    method: "POST",
    headers: { host: "console.example.com" },
    query: {},
    cookies: cookie ? { "jitsu-auth": cookie } : {},
    socket: {},
  };
  const out = await (clearDeadSessionApi.POST as any).handle({ req, res, body: undefined });
  return { out, setCookie: headers["Set-Cookie"] as string | string[] | undefined };
}

describe("clearing the auth cookie of a session that was rejected", () => {
  it("clears a cookie whose session was revoked", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, { tokensValidAfterTime: iso(NOW_S - 600) });
    const r = await clearDeadSession("cookie");
    expect(r.out).toEqual({ cleared: true });
    const cookies = ([] as string[]).concat(r.setCookie ?? []);
    expect(cookies.some(c => c.startsWith("jitsu-auth=;") && /Max-Age=0/i.test(c))).toBe(true);
  });

  it("clears a cookie of a deleted account", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {});
    fb.getUser.mockRejectedValue(Object.assign(new Error("There is no user record"), { code: "auth/user-not-found" }));
    expect((await clearDeadSession("cookie")).out).toEqual({ cleared: true });
  });

  it("leaves a cookie that is still good alone, as when another tab signed in meanwhile", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, { tokensValidAfterTime: iso(NOW_S - 7200) });
    const r = await clearDeadSession("cookie");
    expect(r.out).toEqual({ cleared: false });
    expect(r.setCookie).toBeUndefined();
  });

  it("leaves the cookie alone when it cannot tell, as with a failed Firebase lookup", async () => {
    const seeded = await seedWorkspace();
    await sessionOf(seeded, {});
    fb.getUser.mockRejectedValue(Object.assign(new Error("timeout"), { code: "app/network-timeout" }));
    const r = await clearDeadSession("cookie");
    expect(r.out).toEqual({ cleared: false });
    expect(r.setCookie).toBeUndefined();
  });

  it("does nothing when the request carries no cookie", async () => {
    const r = await clearDeadSession(undefined);
    expect(r.out).toEqual({ cleared: false });
    expect(r.setCookie).toBeUndefined();
  });
});
