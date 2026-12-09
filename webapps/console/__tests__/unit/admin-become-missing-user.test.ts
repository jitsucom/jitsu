import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-321: the admin's user list can be open while an account is deleted, and Become then asks Firebase for it. The
// SDK rejects for a missing account; that is a 404 that says so, and any other SDK failure stays a generic 500.
const sdk = vi.hoisted(() => ({ getUser: vi.fn(), createCustomToken: vi.fn() }));

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue(null) }));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" } }));
vi.mock("../../lib/server/firebase-server", () => ({
  isFirebaseEnabled: () => true,
  getFirebaseUser: vi.fn().mockResolvedValue({
    internalId: "admin",
    authType: "firebase",
    loginProvider: "firebase",
    externalId: "ext-admin",
    email: "admin@example.test",
    name: "Admin",
  }),
  firebase: () => ({ auth: () => ({ getUser: sdk.getUser, createCustomToken: sdk.createCustomToken }) }),
}));
vi.mock("../../lib/server/db", () => ({
  db: {
    prisma: () => ({
      userProfile: {
        findUnique: vi.fn().mockResolvedValue({ admin: true }),
        findFirst: vi.fn().mockResolvedValue({ admin: true }),
      },
    }),
  },
}));
vi.mock("../../lib/server/rate-limit", () => ({
  getRateLimitOpts: () => null,
  getRateLimiter: vi.fn(),
  setRateLimitHeaders: vi.fn(),
}));
vi.mock("../../lib/server/audit-log", () => ({ impersonationAuditLog: vi.fn() }));

const sdkError = (code: string, message = `sdk: ${code}`) => Object.assign(new Error(message), { code });

async function become(externalId: string) {
  const { default: handler } = await import("../../pages/api/admin/become");
  return new Promise<{ status: number; body: any }>(resolve => {
    const out = { status: 200, body: undefined as any };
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
    void handler(
      { method: "POST", url: "/api/admin/become", headers: {}, query: {}, cookies: {}, body: { externalId } } as any,
      res
    );
  });
}

beforeEach(() => {
  sdk.getUser.mockReset();
  sdk.createCustomToken.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/admin/become", () => {
  it("answers 404 for an account that was deleted", async () => {
    sdk.getUser.mockRejectedValue(sdkError("auth/user-not-found"));
    const r = await become("deleted-uid");
    expect(r).toMatchObject({ status: 404, body: { message: "User deleted-uid does not exist" } });
    expect(sdk.createCustomToken).not.toHaveBeenCalled();
  });

  it("answers 400 for an id that cannot name an account", async () => {
    sdk.getUser.mockRejectedValue(sdkError("auth/invalid-uid"));
    const r = await become("z".repeat(129));
    expect(r).toMatchObject({
      status: 400,
      body: { message: "User id must be a non-empty string of at most 128 characters" },
    });
    expect(sdk.createCustomToken).not.toHaveBeenCalled();
  });

  it("keeps any other Firebase failure a generic 500 that does not reveal it", async () => {
    sdk.getUser.mockRejectedValue(
      sdkError("auth/internal-error", "credential file /etc/firebase/key.json is unreadable")
    );
    const r = await become("some-uid");
    expect(r.status).toBe(500);
    expect(r.body).toMatchObject({ error: "internal_error" });
    expect(JSON.stringify(r.body)).not.toContain("/etc/firebase");
  });

  it("still issues the token for an account that exists", async () => {
    sdk.getUser.mockResolvedValue({ uid: "u1", email: "u1@example.test", customClaims: { internalId: "i1" } });
    sdk.createCustomToken.mockResolvedValue("custom-token");
    const r = await become("u1");
    expect(r).toMatchObject({ status: 200, body: { token: "custom-token" } });
  });
});
