import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findFirst: vi.fn(),
  rpc: vi.fn(),
}));

// The wrapper under test is the real one. Only what it reaches for around authentication is replaced: the session
// lookup (nobody is signed in), Firebase (off) and the database (a connector package lookup that finds nothing).
vi.mock("next-auth", () => ({ getServerSession: mocks.session }));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" } }));
vi.mock("../../lib/server/firebase-server", () => ({ isFirebaseEnabled: () => false, getFirebaseUser: vi.fn() }));
vi.mock("juava", async () => ({ ...(await vi.importActual<object>("juava")), rpc: mocks.rpc }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ connectorPackage: { findFirst: mocks.findFirst }, userApiToken: {} }) },
}));

import { createRoute, nextJsApiHandler, type Api } from "../../lib/api";
import { ApiResponseError } from "juava";
import { ApiError } from "../../lib/shared/errors";
import { assertConnectorPackage, isValidPackageId } from "../../lib/server/connector-package";
import { buildOpenApiSpec } from "../../lib/openapi/buildSpec";
import { z } from "zod";

type Sent = { status: number; body: any; headers: Record<string, string> };

function call(
  api: Api,
  opts: { method?: string; headers?: Record<string, string>; query?: any; body?: unknown } = {}
): Promise<Sent> {
  const req: any = {
    method: opts.method ?? "GET",
    url: "/api/test",
    headers: opts.headers ?? {},
    query: opts.query ?? {},
    cookies: {},
    body: opts.body,
  };
  return new Promise<Sent>(resolve => {
    const sent: Sent = { status: 200, body: undefined, headers: {} };
    const res: any = Object.assign(new EventEmitter(), {
      setHeader: (k: string, v: string) => (sent.headers[k.toLowerCase()] = v),
      status(code: number) {
        sent.status = code;
        return res;
      },
      json(b: any) {
        sent.body = b;
        resolve(sent);
        return res;
      },
      send(b: any) {
        sent.body = b;
        resolve(sent);
        return res;
      },
    });
    void nextJsApiHandler(api)(req, res);
  });
}

const throwing = (e: unknown): Api => ({
  GET: {
    auth: false,
    handle: async () => {
      throw e;
    },
  },
});

beforeEach(() => {
  mocks.session.mockReset().mockResolvedValue(null);
  mocks.findFirst.mockReset().mockResolvedValue(null);
  mocks.rpc.mockReset().mockResolvedValue({ results: [{ name: "1.0.0", last_updated: "2026-01-01" }] });
});
afterEach(() => vi.unstubAllEnvs());

describe("unexpected failures in production", () => {
  beforeEach(() => vi.stubEnv("NODE_ENV", "production"));

  const leaky = new Error("connect ECONNREFUSED 10.4.7.2:5432 at /srv/console/lib/server/db.ts:88");

  it("returns a generic message and a reference, and nothing from the exception", async () => {
    const r = await call(throwing(leaky), { headers: { "x-request-id": "req-abc-123" } });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({
      error: "internal_error",
      message: "Internal server error. Reference: req-abc-123",
      requestId: "req-abc-123",
    });
    const text = JSON.stringify(r.body);
    for (const leak of [
      "ECONNREFUSED",
      "10.4.7.2",
      "/srv/console",
      "db.ts",
      "stack",
      "stackArray",
      "details",
      " at ",
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it("treats an ApiError answering 500 the same way, and drops its response object", async () => {
    const e = new ApiError("Response for GET /api/x doesn't match required schema", {
      responseObject: { zodError: { issues: [{ path: ["secretField"] }] } },
    });
    const r = await call(throwing(e), { headers: { "x-request-id": "req-1" } });
    expect(r.status).toBe(500);
    expect(Object.keys(r.body).sort()).toEqual(["error", "message", "requestId"]);
    expect(JSON.stringify(r.body)).not.toContain("secretField");
    expect(JSON.stringify(r.body)).not.toContain("stack");
  });

  it("echoes the request id only when it looks like an id", async () => {
    const hostile = '<img src=x onerror="alert(1)"> ' + "a".repeat(300);
    const r = await call(throwing(leaky), { headers: { "x-request-id": hostile } });
    expect(JSON.stringify(r.body)).not.toContain("onerror");
    expect(r.body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.body.message).toBe(`Internal server error. Reference: ${r.body.requestId}`);
  });

  it("generates a reference when the request has no id header", async () => {
    const r = await call(throwing(leaky));
    expect(r.body.requestId).toBeTruthy();
    expect(r.body.message).toContain(r.body.requestId);
  });

  it.each([
    [400, "Invalid package"],
    [401, "Authorization Required"],
    [403, "User u1 doesn't have access to workspace w1"],
    [404, "Workspace w1 not found"],
  ])("keeps a deliberate %i answer and its message", async (status, message) => {
    const r = await call(throwing(new ApiError(message, { status, responseObject: { workspaceId: "w1" } })));
    expect(r.status).toBe(status);
    expect(r.body).toMatchObject({ message, workspaceId: "w1" });
    expect(r.body.stack).toBeUndefined();
    expect(r.body.requestId).toBeUndefined();
  });
});

describe("outside production", () => {
  it("still returns the stack, so a developer sees the failure without opening the log", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const r = await call(throwing(new Error("boom")));
    expect(r.status).toBe(500);
    expect(r.body.error).toBe("boom");
    expect(r.body.details).toContain("boom");
  });
});

describe("invalid and anonymous requests are not 500", () => {
  beforeEach(() => vi.stubEnv("NODE_ENV", "production"));

  it("rejects an anonymous request to a protected route with 401, without running the handler", async () => {
    const handle = vi.fn(async () => ({ ok: true }));
    const r = await call({ GET: { auth: true, handle } });
    expect(r.status).toBe(401);
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([
    [
      "with a body schema",
      { POST: { auth: false, types: { body: z.object({ email: z.string() }) }, handle: async () => ({ ok: true }) } },
    ],
    ["without a body schema", { POST: { auth: false, handle: async () => ({ ok: true }) } }],
  ] as [string, Api][])("answers 400 for a body that is not JSON, on a route %s", async (_name, api) => {
    const r = await call(api, { method: "POST", body: "{not json" });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Body POST /api/test is not valid JSON");
    expect(r.body.body).toBeUndefined();
  });

  it.each([null, 0, false])("answers 400 for a body of %j on a route with a body schema", async value => {
    const handle = vi.fn(async () => ({ ok: true }));
    const api: Api = { POST: { auth: false, types: { body: z.object({ email: z.string() }) }, handle } };
    const r = await call(api, { method: "POST", body: value });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("Can't parse request body");
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([undefined, ""])("leaves a request with no body (%j) as it was, so the handler still runs", async value => {
    const handle = vi.fn(async ({ body }: { body: unknown }) => ({ got: body ?? null }));
    const withSchema: Api = {
      POST: { auth: false, types: { body: z.object({ email: z.string() }).optional() }, handle: handle as any },
    };
    const withoutSchema: Api = { POST: { auth: false, handle: handle as any } };
    expect((await call(withSchema, { method: "POST", body: value })).status).toBe(200);
    expect((await call(withoutSchema, { method: "POST", body: value })).status).toBe(200);
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("still passes a JSON null to a route without a body schema as no body", async () => {
    const handle = vi.fn(async ({ body }: { body: unknown }) => ({
      got: body === undefined ? "undefined" : "defined",
    }));
    const r = await call({ POST: { auth: false, handle: handle as any } }, { method: "POST", body: null });
    expect(r).toMatchObject({ status: 200, body: { got: "undefined" } });
  });

  it("still accepts a JSON body sent as a string on a route with a body schema", async () => {
    const api: Api = {
      POST: {
        auth: false,
        types: { body: z.object({ email: z.string() }) },
        handle: async ({ body }) => ({ got: body }),
      },
    };
    const r = await call(api, { method: "POST", body: '{"email":"a@b.test"}' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ got: { email: "a@b.test" } });
  });

  it("answers 400 for a query that fails validation", async () => {
    const route = createRoute()
      .GET({ auth: false, query: z.object({ package: z.string() }) })
      .handler(async () => ({ ok: true }));
    const handler = route.toNextApiHandler();
    const sent = await new Promise<Sent>(resolve => {
      const out: Sent = { status: 200, body: undefined, headers: {} };
      const res: any = {
        setHeader: () => {},
        status(c: number) {
          out.status = c;
          return res;
        },
        send(b: any) {
          out.body = b;
          resolve(out);
        },
        json(b: any) {
          out.body = b;
          resolve(out);
        },
      };
      void handler({ method: "GET", url: "/api/x", headers: {}, query: {}, cookies: {} } as any, res);
    });
    expect(sent.status).toBe(400);
  });
});

describe("connector package check", () => {
  it.each([
    "airbyte/source-stripe",
    "jitsucom/source-firebase",
    "gcr.io/linear-public-registry/linear-airbyte-source",
    "source-x",
  ])("accepts %s", id => {
    expect(isValidPackageId(id)).toBe(true);
  });

  it.each([
    "",
    "..",
    "a/../b",
    "airbyte/../../v2/users",
    "airbyte/source-stripe?x=1",
    "airbyte/source-stripe#frag",
    "airbyte/source-stripe%2f..",
    "airbyte//source-stripe",
    "/airbyte/source-stripe",
    "airbyte/source-stripe/",
    "http://169.254.169.254/x",
    "airbyte/source stripe",
    "airbyte\\source",
    "AIRBYTE/source",
    "a/b/c/d/e",
    "a".repeat(256),
  ])("rejects %j", id => {
    expect(isValidPackageId(id)).toBe(false);
  });

  it("answers 400 for a type other than airbyte and for a bad package, never an unexpected error", () => {
    for (const [type, pkg] of [
      ["docker", "airbyte/source-stripe"],
      ["airbyte", "../x"],
    ]) {
      try {
        assertConnectorPackage(type, pkg);
        expect.unreachable("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).status).toBe(400);
        expect((e as ApiError).message).not.toContain(pkg);
      }
    }
  });
});

describe("/api/sources/versions", () => {
  async function versions(query: Record<string, string>) {
    const { default: handler } = await import("../../pages/api/sources/versions");
    const out: Sent = { status: 200, body: undefined, headers: {} };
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
    await handler({ method: "GET", url: "/api/sources/versions", headers: {}, query, cookies: {} } as any, res);
    return out;
  }

  it.each([
    ["a package that is not an image name", { package: "../../v2/users" }],
    ["a query smuggled into the package", { package: "airbyte/source-stripe?page=9" }],
    ["a type other than airbyte", { type: "docker", package: "airbyte/source-stripe" }],
  ])("answers 400 for %s, before any lookup or outbound request", async (_name, query) => {
    const out = await versions(query);
    expect(out.status).toBe(400);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("still lists the versions of a legitimate airbyte package", async () => {
    const out = await versions({ type: "airbyte", package: "airbyte/source-stripe" });
    expect(out.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc.mock.calls[0][0]).toBe(
      "https://hub.docker.com/v2/repositories/airbyte/source-stripe/tags?page_size=200"
    );
    expect(out.body.versions[0]).toMatchObject({ name: "1.0.0", isRelease: true });
  });

  it("answers 404 for a package the registry does not have, without retrying", async () => {
    mocks.rpc.mockRejectedValue(new ApiResponseError("object not found", { message: "object not found" }, {}, 404));
    const out = await versions({ package: "nosuchns/nosuchrepo" });
    expect(out.status).toBe(404);
    expect(out.body.message).toBe("Package not found");
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it("still retries the registry's own failures, and reports a persistent one as a generic 500", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "production");
    try {
      mocks.rpc.mockRejectedValue(new ApiResponseError("unavailable", {}, {}, 503));
      const pending = versions({ package: "airbyte/source-stripe" });
      await vi.advanceTimersByTimeAsync(5_000);
      const out = await pending;
      expect(mocks.rpc).toHaveBeenCalledTimes(3);
      expect(out.status).toBe(500);
      expect(out.body).toMatchObject({ error: "internal_error" });
      expect(JSON.stringify(out.body)).not.toContain("unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers when a retry succeeds after a registry failure", async () => {
    vi.useFakeTimers();
    try {
      mocks.rpc
        .mockRejectedValueOnce(new ApiResponseError("unavailable", {}, {}, 503))
        .mockResolvedValueOnce({ results: [{ name: "latest", last_updated: "2026-01-01" }] });
      const pending = versions({ package: "airbyte/source-stripe" });
      await vi.advanceTimersByTimeAsync(2_000);
      const out = await pending;
      expect(out.status).toBe(200);
      expect(mocks.rpc).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers from the catalog for an external package without calling out", async () => {
    const out = await versions({ package: "gcr.io/linear-public-registry/linear-airbyte-source" });
    expect(out.status).toBe(200);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe("test-error route", () => {
  async function run(env: string) {
    vi.stubEnv("NODE_ENV", env);
    const { default: handler } = await import("../../pages/api/make-error");
    const out: any = { status: 200, body: undefined };
    const res: any = {
      status(c: number) {
        out.status = c;
        return res;
      },
      setHeader: () => res,
      send(b: any) {
        out.body = b;
        return res;
      },
    };
    const outcome = await Promise.resolve(handler({} as any, res)).then(
      () => "returned",
      () => "threw"
    );
    return { ...out, outcome };
  }

  it("is a 404 in production and never throws", async () => {
    const r = await run("production");
    expect(r).toMatchObject({ status: 404, outcome: "returned" });
  });

  it("still throws outside production, where it is used to test error handling", async () => {
    expect((await run("development")).outcome).toBe("threw");
  });
});

describe("public API description", () => {
  it("lists no admin, internal or test route", () => {
    const paths = Object.keys(buildOpenApiSpec().paths ?? {});
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p).not.toMatch(/\/admin\b|make-error|\/auth\/|\/oauth\/|sync-quota|domains|\/mcp/);
    }
  });
});
