import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-297: the routes that accept a Firebase ID token from the client must ask Firebase whether it was revoked at sign-out,
// so that a stolen ID token cannot mint a new 5-day session cookie (create-session) or fake a login event (audit-login).
// Only the Firebase boundary is mocked; the route code and cookie logic are real.
const verifyIdToken = vi.fn();
const createSessionCookie = vi.fn(async (_idToken: string, expiresIn?: number) => ({
  cookie: "cookie",
  expiresIn: expiresIn ?? 5 * 24 * 3600 * 1000,
}));
vi.mock("../../lib/server/firebase-server", async orig => ({
  ...(await orig<any>()),
  firebase: () => ({ auth: () => ({ verifyIdToken }) }),
  createSessionCookie: (...a: any[]) => (createSessionCookie as any)(...a),
}));

const goodToken = { email: "u@example.com", email_verified: true, firebase: { sign_in_provider: "google.com" } };

async function createSession() {
  const { api } = await import("../../pages/api/fb-auth/create-session");
  const headers: Record<string, any> = {};
  const res: any = { setHeader: (k: string, v: any) => (headers[k] = v) };
  const req: any = { cookies: { "fb-csrfToken": "x" }, headers: { host: "console.example.com" }, socket: {} };
  try {
    const out = await (api.POST as any).handle({ req, body: { csrfToken: "x", idToken: "tok" }, res });
    return { out, setCookie: headers["Set-Cookie"], error: undefined as any };
  } catch (e: any) {
    return { out: undefined, setCookie: headers["Set-Cookie"], error: e };
  }
}

beforeEach(() => {
  verifyIdToken.mockReset();
  createSessionCookie.mockClear();
});

describe("create-session", () => {
  it("asks Firebase to check revocation when it verifies the ID token", async () => {
    verifyIdToken.mockResolvedValue(goodToken);
    await createSession();
    expect(verifyIdToken).toHaveBeenCalledWith("tok", true);
  });

  it("mints no cookie for an ID token that was revoked at sign-out, and answers 401 with a code the browser recognizes", async () => {
    verifyIdToken.mockRejectedValue(
      Object.assign(new Error("The Firebase ID token has been revoked."), { code: "auth/id-token-revoked" })
    );
    const r = await createSession();
    expect(r.error).toBeDefined();
    // a 500 here left the browser on an error screen; 401 with this code lets it sign out and go to the sign-in page
    expect(r.error.status).toBe(401);
    expect(r.error.responseObject).toEqual({ code: "session_revoked" });
    expect(createSessionCookie).not.toHaveBeenCalled();
    // the cookie is cleared by a separate call (clear-dead-session), not by this response: a Set-Cookie delete would also remove a
    // fresh cookie that another tab set in the meantime
    expect(r.setCookie).toBeUndefined();
  });

  it("answers 401 with the same code for a disabled account", async () => {
    verifyIdToken.mockRejectedValue(
      Object.assign(new Error("The user record is disabled."), { code: "auth/user-disabled" })
    );
    const r = await createSession();
    expect(r.error?.status).toBe(401);
    expect(r.error?.responseObject).toEqual({ code: "session_revoked" });
    expect(createSessionCookie).not.toHaveBeenCalled();
    // the cookie is cleared by a separate call (clear-dead-session), not by this response: a Set-Cookie delete would also remove a
    // fresh cookie that another tab set in the meantime
    expect(r.setCookie).toBeUndefined();
  });

  // The revocation check looks the account up. For an account that was deleted, the browser must end up on the sign-in page,
  // as it does for a disabled one, and not on an error screen: getFirebaseUser treats the same case as signed out.
  it("answers 401 with the same code for an account that was deleted", async () => {
    verifyIdToken.mockRejectedValue(
      Object.assign(new Error("There is no user record corresponding to the provided identifier."), {
        code: "auth/user-not-found",
      })
    );
    const r = await createSession();
    expect(r.error?.status).toBe(401);
    expect(r.error?.responseObject).toEqual({ code: "session_revoked" });
    expect(createSessionCookie).not.toHaveBeenCalled();
    // the cookie is cleared by a separate call (clear-dead-session), not by this response: a Set-Cookie delete would also remove a
    // fresh cookie that another tab set in the meantime
    expect(r.setCookie).toBeUndefined();
  });

  it("lets any other verification failure through unchanged", async () => {
    verifyIdToken.mockRejectedValue(
      Object.assign(new Error("Firebase ID token has expired."), { code: "auth/id-token-expired" })
    );
    const r = await createSession();
    expect(r.error?.status).toBeUndefined();
    expect(r.error?.code).toBe("auth/id-token-expired");
    // an expired token is not a revoked session: the cookie is left as it is
    expect(r.setCookie).toBeUndefined();
  });
});

describe("audit-login", () => {
  it("asks Firebase to check revocation when it verifies the ID token", async () => {
    verifyIdToken.mockRejectedValue(new Error("revoked"));
    const { api } = await import("../../pages/api/fb-auth/audit-login");
    const req: any = { headers: { host: "console.example.com" }, socket: {} };
    // failures are swallowed by the route (a login must never be blocked by its audit), so only the call is checked
    await (api.POST as any).handle({ req, body: { idToken: "tok" }, res: { setHeader() {} } }).catch(() => undefined);
    expect(verifyIdToken).toHaveBeenCalledWith("tok", true);
  });
});
