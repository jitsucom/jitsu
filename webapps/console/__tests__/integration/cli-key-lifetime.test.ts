import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import keysRoute from "../../pages/api/user/keys";
import cliKeyRoute from "../../pages/api/user/cli-key";
import { CLI_KEY_MAX_LIFETIME_DAYS } from "../../lib/shared/cli-key-lifetime";

// JITSU-377: a CLI key always expires, at most CLI_KEY_MAX_LIFETIME_DAYS after it was created, whichever path writes
// it. The routes are called through their real handlers against a real database, as the signed-in user.

const session = vi.hoisted(() => ({ user: undefined as any }));
vi.mock("../../lib/server/firebase-server", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/firebase-server")>()),
  isFirebaseEnabled: () => true,
  getFirebaseUser: async () => session.user,
}));

beforeEach(() => {
  session.user = undefined;
});

const DAY = 24 * 60 * 60 * 1000;
const MAX = CLI_KEY_MAX_LIFETIME_DAYS * DAY;

async function signedIn() {
  const { user } = await seedWorkspace();
  session.user = { ...user, authType: "firebase", tokenId: undefined };
  return user;
}

async function call(handler: any, method: string, body?: any, query: any = {}) {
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
  await handler({ method, headers: { host: "localhost" }, query, body, cookies: {}, url: "/" }, res);
  return res;
}

async function storedKey(userId: string, type: string, createdAt: Date, expiresAt: Date | null) {
  const id = randomId(32);
  await deps().prisma.userApiToken.create({
    data: { id, hint: "x***", hash: createHash(randomId(24)), userId, type, createdAt, expiresAt },
  });
  return id;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A 400 from the CLI key rule, not from request parsing. */
function expectCliRefusal(res: any) {
  expect(res.statusCode).toBe(400);
  expect(JSON.stringify(res.body)).toContain("A CLI key");
}

const expiryOf = async (id: string) =>
  (await deps().prisma.userApiToken.findUniqueOrThrow({ where: { id } })).expiresAt;

describe("issuing a CLI key (GET /api/user/cli-key)", () => {
  it("stores a key that expires at the maximum lifetime", async () => {
    await signedIn();
    const before = Date.now();
    const res = await call(cliKeyRoute, "GET");
    expect(res.statusCode).toBe(200);
    const stored = await expiryOf(res.body.id);
    expect(stored).not.toBeNull();
    expect(stored!.getTime() - before).toBeGreaterThan(MAX - DAY);
    expect(stored!.getTime() - before).toBeLessThanOrEqual(MAX + 60_000);
  });
});

describe("creating a key of type cli (POST /api/user/keys)", () => {
  it("gives it the maximum lifetime when no expiry is sent", async () => {
    await signedIn();
    for (const expiresAt of [undefined, null]) {
      const res = await call(keysRoute, "POST", { type: "cli", name: "laptop", expiresAt });
      expect(res.statusCode).toBe(200);
      const stored = await expiryOf(res.body.id);
      expect(stored).not.toBeNull();
      expect(stored!.getTime() - Date.now()).toBeGreaterThan(MAX - DAY);
    }
  });

  it("refuses an expiry past the maximum and keeps a shorter one", async () => {
    await signedIn();
    const tooLate = await call(keysRoute, "POST", { type: "cli", expiresAt: iso(Date.now() + MAX + DAY) });
    expectCliRefusal(tooLate);
    const sooner = new Date(Date.now() + 7 * DAY);
    const ok = await call(keysRoute, "POST", { type: "cli", expiresAt: sooner.toISOString() });
    expect(ok.statusCode).toBe(200);
    expect((await expiryOf(ok.body.id))!.getTime()).toBe(sooner.getTime());
  });

  it("leaves other key types able to never expire", async () => {
    await signedIn();
    const res = await call(keysRoute, "POST", { name: "service" });
    expect(res.statusCode).toBe(200);
    expect(await expiryOf(res.body.id)).toBeNull();
  });
});

describe("editing a CLI key's expiry (PATCH /api/user/keys)", () => {
  it("refuses clearing the expiry", async () => {
    const user = await signedIn();
    const created = new Date(Date.now() - 10 * DAY);
    const original = new Date(created.getTime() + MAX);
    const id = await storedKey(user.internalId, "cli", created, original);
    const res = await call(keysRoute, "PATCH", { expiresAt: null }, { id });
    expectCliRefusal(res);
    expect((await expiryOf(id))!.getTime()).toBe(original.getTime());
  });

  it("refuses extending past the maximum lifetime counted from creation", async () => {
    const user = await signedIn();
    const created = new Date(Date.now() - 10 * DAY);
    const original = new Date(created.getTime() + MAX);
    const id = await storedKey(user.internalId, "cli", created, original);
    const res = await call(keysRoute, "PATCH", { expiresAt: iso(created.getTime() + MAX + DAY) }, { id });
    expectCliRefusal(res);
    expect((await expiryOf(id))!.getTime()).toBe(original.getTime());
  });

  it("allows shortening, and renaming without touching the expiry", async () => {
    const user = await signedIn();
    const created = new Date(Date.now() - 10 * DAY);
    const id = await storedKey(user.internalId, "cli", created, new Date(created.getTime() + MAX));
    const sooner = new Date(Date.now() + DAY);
    expect((await call(keysRoute, "PATCH", { expiresAt: sooner.toISOString() }, { id })).statusCode).toBe(200);
    expect((await expiryOf(id))!.getTime()).toBe(sooner.getTime());
    expect((await call(keysRoute, "PATCH", { name: "renamed" }, { id })).statusCode).toBe(200);
    expect((await expiryOf(id))!.getTime()).toBe(sooner.getTime());
  });

  it("leaves other key types free to clear their expiry", async () => {
    const user = await signedIn();
    const id = await storedKey(user.internalId, "api", new Date(), new Date(Date.now() + DAY));
    const res = await call(keysRoute, "PATCH", { expiresAt: null }, { id });
    expect(res.statusCode).toBe(200);
    expect(await expiryOf(id)).toBeNull();
  });
});

describe("editing an older CLI key stored without a type", () => {
  // Older CLI keys have no stored type; authentication treats them as CLI keys by their jitsu-cli- id.
  async function legacyKey(userId: string, createdAt: Date, expiresAt: Date | null) {
    const id = `jitsu-cli-${randomId(22)}`;
    await deps().prisma.userApiToken.create({
      data: { id, hint: "x***", hash: createHash(randomId(24)), userId, type: null, createdAt, expiresAt },
    });
    return id;
  }

  it("holds it to the same limit: no clearing, no extending, renaming works", async () => {
    const user = await signedIn();
    const created = new Date(Date.now() - 10 * DAY);
    const original = new Date(created.getTime() + MAX);
    const id = await legacyKey(user.internalId, created, original);
    expectCliRefusal(await call(keysRoute, "PATCH", { expiresAt: null }, { id }));
    expectCliRefusal(await call(keysRoute, "PATCH", { expiresAt: iso(created.getTime() + MAX + DAY) }, { id }));
    expect((await expiryOf(id))!.getTime()).toBe(original.getTime());
    expect((await call(keysRoute, "PATCH", { name: "renamed" }, { id })).statusCode).toBe(200);
  });

  it("cannot be given an expiry on a key that has none and is past its limit", async () => {
    const user = await signedIn();
    const id = await legacyKey(user.internalId, new Date(Date.now() - 400 * DAY), null);
    expectCliRefusal(await call(keysRoute, "PATCH", { expiresAt: iso(Date.now() + 30 * DAY) }, { id }));
    expect(await expiryOf(id)).toBeNull();
  });
});

describe("the stored creation time and the expiry limit agree", () => {
  it("stores createdAt from the instant the expiry was computed, so the same expiry can be sent back", async () => {
    await signedIn();
    const issued = await call(cliKeyRoute, "GET");
    const posted = await call(keysRoute, "POST", { type: "cli" });
    for (const res of [issued, posted]) {
      expect(res.statusCode).toBe(200);
      const row = await deps().prisma.userApiToken.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row.expiresAt!.getTime() - row.createdAt.getTime()).toBe(MAX);
      const back = await call(keysRoute, "PATCH", { expiresAt: row.expiresAt!.toISOString() }, { id: row.id });
      expect(back.statusCode).toBe(200);
    }
  });
});
