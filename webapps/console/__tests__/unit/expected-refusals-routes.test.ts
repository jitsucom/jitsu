import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "juava";

// JITSU-321: in production the response of an unexpected 500 is generic. A refusal the caller can act on (sign-up is
// disabled, the current password is wrong, the invitation is not there) must therefore carry its own status, and the
// message and `code` the front end shows or branches on. These run the real wrapper, in production mode, with an API
// key as the caller; only the database and the services around it are replaced.
const db = vi.hoisted(() => ({
  userApiToken: { findUnique: vi.fn(), update: vi.fn() },
  userProfile: { findUnique: vi.fn(), findFirst: vi.fn() },
  userPassword: { findFirst: vi.fn(), update: vi.fn() },
  workspace: { findFirst: vi.fn() },
  workspaceAccess: { findFirst: vi.fn(), count: vi.fn() },
  invitationToken: { findFirst: vi.fn() },
  getFirebaseUser: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue(null) }));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" }, getOrCreateUser: vi.fn() }));
vi.mock("../../lib/server/firebase-server", () => ({
  isFirebaseEnabled: () => false,
  getFirebaseUser: db.getFirebaseUser,
  linkFirebaseUser: vi.fn(),
}));
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => db } }));
vi.mock("../../lib/server/telemetry", () => ({ initTelemetry: vi.fn(), withProductAnalytics: vi.fn() }));
vi.mock("../../lib/server/ee", () => ({ onUserCreated: vi.fn(), isEEAvailable: () => false }));
vi.mock("../../lib/server/user-preferences", () => ({ getUserPreferenceService: vi.fn() }));
// The limiter reads its counters from the database; the limits themselves are covered in rate-limit.test.ts.
vi.mock("../../lib/server/rate-limit", () => ({
  getRateLimitOpts: () => null,
  getRateLimiter: vi.fn(),
  setRateLimitHeaders: vi.fn(),
}));

type Sent = { status: number; body: any };

function call(handler: any, opts: { method?: string; query?: any; body?: any; auth?: boolean } = {}): Promise<Sent> {
  const req: any = {
    method: opts.method ?? "GET",
    url: "/api/test",
    headers: opts.auth === false ? {} : { authorization: "Bearer k1:secret" },
    query: opts.query ?? {},
    cookies: {},
    body: opts.body,
  };
  return new Promise<Sent>(resolve => {
    const out: Sent = { status: 200, body: undefined };
    const res: any = {
      setHeader: () => res,
      status(c: number) {
        out.status = c;
        return res;
      },
      send(b: any) {
        out.body = b;
        resolve(out);
        return res;
      },
      json(b: any) {
        out.body = b;
        resolve(out);
        return res;
      },
    };
    vi.stubEnv("NODE_ENV", "production");
    void handler(req, res);
  });
}

function signedInAs(loginProvider: string) {
  db.userApiToken.findUnique.mockResolvedValue({
    id: "k1",
    hash: createHash("secret"),
    userId: "u1",
    oauthClientId: null,
    expiresAt: null,
    type: null,
    workspaceId: null,
    role: null,
  });
  db.userProfile.findUnique.mockResolvedValue({
    id: "u1",
    externalUsername: "u",
    externalId: "e1",
    loginProvider,
    email: "u@example.test",
    name: "U",
  });
}

beforeEach(() => {
  for (const group of Object.values(db)) {
    if (typeof group === "function") group.mockReset();
    else for (const fn of Object.values(group)) fn.mockReset();
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/api/user/change-password", () => {
  const body = { currentPassword: "wrong", newPassword: "new-password" };
  async function change(b = body) {
    const { default: handler } = await import("../../pages/api/user/change-password");
    return call(handler, { method: "POST", body: b });
  }

  it("answers 400 with the message for a login that has no password", async () => {
    signedInAs("firebase");
    const r = await change();
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Only credentials login is supported");
  });

  it("answers 400 when no password is set", async () => {
    signedInAs("credentials");
    db.userPassword.findFirst.mockResolvedValue(null);
    const r = await change();
    expect(r).toMatchObject({ status: 400, body: { message: "Password is not set" } });
  });

  it("answers 400 with the message the dialog shows when the current password is wrong", async () => {
    signedInAs("credentials");
    db.userPassword.findFirst.mockResolvedValue({ hash: createHash("right"), changeAtNextLogin: false });
    const r = await change();
    expect(r).toMatchObject({ status: 400, body: { message: "Current password is invalid" } });
    expect(db.userPassword.update).not.toHaveBeenCalled();
  });

  it("still changes the password when the current one is right", async () => {
    signedInAs("credentials");
    db.userPassword.findFirst.mockResolvedValue({ hash: createHash("right"), changeAtNextLogin: false });
    const r = await change({ currentPassword: "right", newPassword: "new-password" });
    expect(r.status).toBe(200);
    expect(db.userPassword.update).toHaveBeenCalledTimes(1);
  });
});

describe("/api/init-user when sign-up is disabled", () => {
  it("answers 403 and keeps the code the front end branches on", async () => {
    vi.stubEnv("DISABLE_SIGNUP", "true");
    vi.resetModules();
    signedInAs("credentials");
    db.workspaceAccess.findFirst.mockResolvedValue(null);
    db.userProfile.findFirst.mockResolvedValue(null);
    const { default: handler } = await import("../../pages/api/init-user");
    const r = await call(handler);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ message: "Sign up is disabled", code: "signup-disabled" });
    expect(r.body.error).toBeUndefined();
  });
});

describe("/api/workspace/[workspaceIdOrSlug]/users invitations", () => {
  async function invite(body: any) {
    const { default: handler } = await import("../../pages/api/workspace/[workspaceIdOrSlug]/users/index");
    signedInAs("credentials");
    db.workspace.findFirst.mockResolvedValue({ id: "ws1", name: "W" });
    db.workspaceAccess.findFirst.mockResolvedValue({ role: "owner" });
    return call(handler, { method: "POST", query: { workspaceIdOrSlug: "ws1" }, body });
  }

  it("answers 409 for an address that is already invited", async () => {
    db.invitationToken.findFirst.mockResolvedValue({ id: "t1", token: "tok" });
    const r = await invite({ email: "a@b.test" });
    expect(r).toMatchObject({ status: 409, body: { message: "User a@b.test is already invited" } });
  });

  it.each([{ resend: true }, { cancel: true }])(
    "answers 404 when there is no invitation to act on (%j)",
    async flag => {
      db.invitationToken.findFirst.mockResolvedValue(null);
      const r = await invite({ email: "a@b.test", ...flag });
      expect(r).toMatchObject({ status: 404, body: { message: "invitation for a@b.test not found" } });
    }
  );

  it("answers 404 with the message for a workspace that does not exist", async () => {
    const { default: handler } = await import("../../pages/api/workspace/[workspaceIdOrSlug]/users/index");
    signedInAs("credentials");
    db.workspace.findFirst.mockResolvedValue(null);
    const r = await call(handler, {
      method: "POST",
      query: { workspaceIdOrSlug: "nope" },
      body: { email: "a@b.test" },
    });
    expect(r).toMatchObject({ status: 404, body: { message: "Can't find workspace nope" } });
  });
});

describe("/api/fb-auth/create-user", () => {
  it("answers 401 when there is no Firebase user", async () => {
    db.getFirebaseUser.mockResolvedValue(null);
    const { api } = await import("../../pages/api/fb-auth/create-user");
    const { nextJsApiHandler } = await import("../../lib/api");
    const r = await call(nextJsApiHandler(api), { method: "POST", auth: false });
    expect(r).toMatchObject({ status: 401, body: { message: "Not authorized" } });
  });
});

describe("getWorkspace", () => {
  it("rejects with a 404 and the message when the workspace is not there", async () => {
    db.workspace.findFirst.mockResolvedValue(null);
    const { getWorkspace } = await import("../../lib/api");
    await expect(getWorkspace("nope")).rejects.toMatchObject({ status: 404, message: "Workspace nope not found" });
  });
});
