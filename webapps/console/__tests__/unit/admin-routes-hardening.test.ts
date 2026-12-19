import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  verifyAdmin: vi.fn(),
  listUsers: vi.fn(),
  sdkGetUser: vi.fn(),
  checkQuota: vi.fn(),
}));

// `lib/api` is replaced here only for what the admin routes call into: who is signed in and whether they are an admin.
// The wrapper's own handling of errors is covered in api-error-hardening.test.ts.
vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>("../../lib/api");
  return { ...actual, getUser: mocks.getUser, verifyAdmin: mocks.verifyAdmin };
});
vi.mock("../../lib/server/firebase-server", () => ({
  isFirebaseEnabled: () => true,
  firebase: () => ({ auth: () => ({ listUsers: mocks.listUsers, getUser: mocks.sdkGetUser }) }),
  getFirebaseUser: vi.fn(),
}));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" } }));
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));
vi.mock("../../lib/server/sync", () => ({ checkQuota: mocks.checkQuota }));
vi.mock("../../lib/server/ee", () => ({ isEEAvailable: () => false }));
// The template route rejects an unknown name before it renders anything, so the MJML renderer and the real templates
// are not under test (and `mjml-react`, which they load, needs an `html-minifier` that is not installed everywhere).
// The stub keeps what the lookup depends on: a module whose own exports are the template names.
vi.mock("mjml", () => ({ default: vi.fn() }));
vi.mock("../../lib/server/templates", () => ({ KnownTemplate: () => null }));

import { ApiError } from "../../lib/shared/errors";

function response() {
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    setHeader: () => res,
    status(c: number) {
      out.status = c;
      return res;
    },
    send(b: any) {
      out.body = b;
      return res;
    },
    json(b: any) {
      out.body = b;
      return res;
    },
  };
  return { res, out };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/admin/users", () => {
  async function get() {
    const { default: handler } = await import("../../pages/api/admin/users");
    const { res, out } = response();
    await handler({ query: {}, headers: {} } as any, res);
    return out;
  }

  it("answers 401 when nobody is signed in, not a 500 with an internal message", async () => {
    mocks.getUser.mockResolvedValue(undefined);
    const out = await get();
    expect(out.status).toBe(401);
    expect(JSON.stringify(out.body)).not.toContain("is not authenticated");
    expect(mocks.verifyAdmin).not.toHaveBeenCalled();
    expect(mocks.listUsers).not.toHaveBeenCalled();
  });

  it("answers 401 for an invalid key, and 403 for a signed-in user who is not an admin", async () => {
    mocks.getUser.mockRejectedValueOnce(new ApiError("Invalid API key id k1", { status: 401 }));
    expect((await get()).status).toBe(401);

    mocks.getUser.mockResolvedValue({ internalId: "u1" });
    mocks.verifyAdmin.mockRejectedValue(new ApiError("User u1 is not an admin", { status: 403 }));
    const out = await get();
    expect(out.status).toBe(403);
    expect(mocks.listUsers).not.toHaveBeenCalled();
  });

  it("answers 404 for a Firebase user that does not exist, and keeps other Firebase failures generic", async () => {
    mocks.getUser.mockResolvedValue({ internalId: "u1" });
    mocks.verifyAdmin.mockResolvedValue(undefined);
    vi.stubEnv("NODE_ENV", "production");
    const get = async () => {
      const { default: handler } = await import("../../pages/api/admin/users");
      const { res, out } = response();
      await handler({ query: { externalId: "deleted-uid" }, headers: {} } as any, res);
      return out;
    };

    // firebase-admin rejects for a uid it does not know; it never returns an empty record
    mocks.sdkGetUser.mockRejectedValueOnce(
      Object.assign(new Error("There is no user record corresponding to the provided identifier."), {
        code: "auth/user-not-found",
      })
    );
    const missing = await get();
    expect(missing).toMatchObject({ status: 404, body: { error: "User deleted-uid does not exist" } });

    mocks.sdkGetUser.mockRejectedValueOnce(
      Object.assign(new Error("The uid must be a non-empty string with at most 128 characters."), {
        code: "auth/invalid-uid",
      })
    );
    const malformed = await get();
    expect(malformed).toMatchObject({
      status: 400,
      body: { error: "User id must be a non-empty string of at most 128 characters" },
    });

    mocks.sdkGetUser.mockRejectedValueOnce(
      Object.assign(new Error("credential file /etc/firebase/key.json is unreadable"), { code: "auth/internal-error" })
    );
    const broken = await get();
    expect(broken.status).toBe(500);
    expect(broken.body).toMatchObject({ error: "internal_error" });
    expect(JSON.stringify(broken.body)).not.toContain("/etc/firebase");
  });

  it("hides an unexpected failure behind a reference in production, and keeps it in development", async () => {
    mocks.getUser.mockResolvedValue({ internalId: "u1" });
    mocks.verifyAdmin.mockResolvedValue(undefined);
    mocks.listUsers.mockRejectedValue(new Error("credential file /etc/firebase/key.json is unreadable"));

    vi.stubEnv("NODE_ENV", "production");
    const prod = await get();
    expect(prod.status).toBe(500);
    expect(prod.body).toMatchObject({ error: "internal_error" });
    expect(JSON.stringify(prod.body)).not.toContain("/etc/firebase");

    vi.stubEnv("NODE_ENV", "development");
    const dev = await get();
    expect(dev.status).toBe(500);
    expect(JSON.stringify(dev.body)).toContain("/etc/firebase");
  });
});

describe("/api/admin/email-templates/[template]", () => {
  async function render(template: unknown) {
    const { api } = await import("../../pages/api/admin/email-templates/[template]");
    mocks.verifyAdmin.mockResolvedValue(undefined);
    return api.POST!.handle({
      user: { internalId: "u1" } as any,
      body: { props: {} },
      query: { template },
      req: {} as any,
      res: {} as any,
    });
  }

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty", "doesNotExist", "", 5, undefined])(
    "answers 400 for the template name %j, not an unexpected error",
    async name => {
      await expect(render(name)).rejects.toMatchObject({ status: 400, message: "Unknown email template" });
    }
  );

  it("lets a template that exists through to rendering", async () => {
    // The MJML renderer is stubbed, so reaching it (and failing on its empty result) shows the name was accepted.
    await expect(render("KnownTemplate")).rejects.not.toMatchObject({ status: 400 });
  });

  it("checks admin before it looks at the name", async () => {
    const { api } = await import("../../pages/api/admin/email-templates/[template]");
    mocks.verifyAdmin.mockRejectedValue(new ApiError("User u1 is not an admin", { status: 403 }));
    await expect(
      api.POST!.handle({
        user: {} as any,
        body: { props: {} },
        query: { template: "constructor" },
        req: {} as any,
        res: {} as any,
      })
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("/api/admin/sync-quota-check", () => {
  async function call(headers: Record<string, string>) {
    vi.resetModules();
    vi.stubEnv("SYNCCTL_AUTH_KEY", "right-key");
    const { default: handler } = await import("../../pages/api/admin/sync-quota-check");
    const { res, out } = response();
    await handler(
      {
        method: "GET",
        url: "/api/admin/sync-quota-check",
        headers,
        cookies: {},
        query: { workspaceId: "w", syncId: "s", package: "p", version: "v" },
      } as any,
      res
    );
    return out;
  }

  it.each([
    ["no credentials", {}],
    ["an empty bearer", { authorization: "Bearer " }],
    ["a wrong key", { authorization: "Bearer wrong-key" }],
  ])("rejects %s with 401 before any quota logic runs", async (_name, headers) => {
    const out = await call(headers);
    expect(out.status).toBe(401);
    expect(mocks.checkQuota).not.toHaveBeenCalled();
  });
});
