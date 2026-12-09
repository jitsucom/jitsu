import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "juava";

// JITSU-321: the body check now validates a JSON `null` on routes that have a body schema. The sync state route reads
// "no body, an empty one, or null" as a request to reset the saved cursor, so its schema has to accept all three. The
// real route runs here, through the real wrapper; only the database and the sync service are replaced.
const m = vi.hoisted(() => ({ reset: vi.fn(), set: vi.fn(), token: vi.fn(), profile: vi.fn() }));

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue(null) }));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" } }));
vi.mock("../../lib/server/firebase-server", () => ({ isFirebaseEnabled: () => false, getFirebaseUser: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: {
    prisma: () => ({
      userApiToken: { findUnique: m.token, update: vi.fn() },
      userProfile: { findUnique: m.profile, findFirst: vi.fn() },
    }),
  },
}));
vi.mock("../../lib/server/rate-limit", () => ({
  getRateLimitOpts: () => null,
  getRateLimiter: vi.fn(),
  setRateLimitHeaders: vi.fn(),
}));
vi.mock("../../lib/server/route-services", () => ({
  syncService: () => ({ resetSyncState: m.reset, setSyncState: m.set }),
}));

async function post(body: unknown) {
  const { default: handler } = await import("../../pages/api/[workspaceId]/sources/state");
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
      },
      json(b: any) {
        out.body = b;
        resolve(out);
      },
    };
    void handler(
      {
        method: "POST",
        url: "/api/w/sources/state",
        headers: { authorization: "Bearer k1:secret", "content-type": "application/json" },
        query: { workspaceId: "w", syncId: "s", stream: "st" },
        cookies: {},
        body,
      } as any,
      res
    );
  });
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.token.mockResolvedValue({
    id: "k1",
    hash: createHash("secret"),
    userId: "u1",
    oauthClientId: null,
    expiresAt: null,
    type: null,
    workspaceId: null,
    role: null,
  });
  m.profile.mockResolvedValue({
    id: "u1",
    externalUsername: "u",
    externalId: "e",
    loginProvider: "credentials",
    email: "u@example.test",
    name: "U",
  });
  m.reset.mockResolvedValue({ ok: true });
  m.set.mockResolvedValue({ ok: true });
  vi.stubEnv("NODE_ENV", "production");
});

describe("/api/[workspaceId]/sources/state POST", () => {
  it.each([
    ["a JSON null", null],
    ["an empty object (what the sync state page sends)", {}],
    ["no body at all", undefined],
  ])("resets the saved cursor for %s", async (_name, body) => {
    const r = await post(body);
    expect(r.status).toBe(200);
    expect(m.reset).toHaveBeenCalledTimes(1);
    expect(m.set).not.toHaveBeenCalled();
  });

  it("sets the state when a body with content is sent", async () => {
    const r = await post({ cursor: "2026-01-01" });
    expect(r.status).toBe(200);
    expect(m.set).toHaveBeenCalledTimes(1);
    expect(m.reset).not.toHaveBeenCalled();
  });

  it.each([7, true, "text"])("still rejects a body that is not an object (%j), without resetting", async body => {
    const r = await post(body);
    expect(r.status).toBe(400);
    expect(m.reset).not.toHaveBeenCalled();
    expect(m.set).not.toHaveBeenCalled();
  });
});
