import { afterEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { OAuthHandlers } from "../../lib/server/mcp-server/oauth";
import { PUBLIC_CLIENT_MARKER } from "../../lib/server/mcp-server/clients";
import { PgKvStore } from "../../lib/server/kv";
import { McpServer } from "../../lib/server/mcp-server";
import keysRoute from "../../pages/api/user/keys";
import { PUBLIC_CLIENT_REFRESH_LIMIT, PUBLIC_CLIENT_REFRESH_WINDOW_MS } from "../../lib/server/mcp-server/oauth";

// JITSU-207 item 3: a client that registers with token_endpoint_auth_method "none" is a public client. It gets no secret
// and is accepted at the token endpoint on PKCE alone. Every other client keeps today's behaviour: a secret is issued
// and required.

// Approving an OAuth client needs a signed-in session, so getUser returns the session user set by approveCode().
const session = vi.hoisted(() => ({ user: undefined as any }));
vi.mock("../../lib/api", async importOriginal => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return { ...actual, getUser: async (res: any, req: any) => session.user ?? actual.getUser(res, req) };
});

function memoryKv(): any {
  const m = new Map<string, any>();
  return {
    get: async (k: string) => m.get(k),
    set: async (k: string, v: any) => (m.set(k, v), true),
    del: async (k: string) => m.delete(k),
    getDel: async (k: string) => {
      const v = m.get(k);
      m.delete(k);
      return v;
    },
    scanByPrefix: async () => [],
  };
}

function makeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, any>,
    setHeader(n: string, v: any) {
      this.headers[n] = v;
    },
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    json(b: any) {
      this.body = b;
      return this;
    },
  };
  return res;
}

const req = (body: any) => ({ method: "POST", headers: {}, socket: {}, query: {}, cookies: {}, body } as any);
const redirect = "https://client.example/callback";

function newHandlers(
  kv: any = memoryKv(),
  publicClientsEnabled?: () => boolean,
  refreshLimitWindowMs?: () => number | undefined
) {
  return new OAuthHandlers({
    prisma: deps().prisma,
    kv,
    accessTokenTtlSec: 3600,
    refreshTokenTtlDays: 30,
    // public clients are on in these tests unless one says otherwise: a bare handler is off (see the switch tests)
    publicClientsEnabled: publicClientsEnabled ?? (() => true),
    ...(refreshLimitWindowMs ? { refreshLimitWindowMs } : {}),
  });
}

async function register(handlers: OAuthHandlers, extra: Record<string, unknown> = {}) {
  const res = makeRes();
  await handlers.register(req({ client_name: "Some client", redirect_uris: [redirect], ...extra }), res);
  return res;
}

// Registers a client, approves it as a signed-in user and returns the authorization code with its PKCE verifier.
async function approveCode(handlers: OAuthHandlers, clientId: string, asUser?: any) {
  const user = asUser ?? (await seedWorkspace()).user;
  session.user = { ...user, authType: "next-auth" };
  const verifier = randomId({ digits: 64, strongRandom: true });
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const approved = makeRes();
  await handlers.approve(
    req({
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      response_type: "code",
    }),
    approved
  );
  expect(approved.statusCode).toBe(200);
  const code = new URL(approved.body.redirect_to).searchParams.get("code")!;
  return { code, verifier, user };
}

async function exchange(handlers: OAuthHandlers, body: Record<string, unknown>) {
  const res = makeRes();
  await handlers.token(req({ grant_type: "authorization_code", redirect_uri: redirect, ...body }), res);
  return res;
}

// PR 1678 review (third round): a client without a secret has only PKCE between its authorization code and anyone who can read the
// callback, so the code must not travel in the clear. The MCP authorization specification requires a redirect URI to be a
// localhost URL or an HTTPS URL. A client that has a secret keeps what it had: the whitelist and the secret are its protection.
describe("redirect URIs of a client without a secret", () => {
  const none = { token_endpoint_auth_method: "none" };
  const registerNamed = async (handlers: OAuthHandlers, name: string, redirectUris: string[], extra = none) => {
    const res = makeRes();
    await handlers.register(req({ client_name: name, redirect_uris: redirectUris, ...extra }), res);
    return res;
  };

  it.each([
    "http://client.example/callback",
    "http://203.0.113.9:8080/callback",
    "http://localhost.evil.example/callback",
    "http://127.0.0.1.evil.example/callback",
    "http://128.0.0.1/callback",
  ])("refuses %s and registers nothing", async uri => {
    const name = `plain-http-${randomId({ digits: 8 })}`;
    const res = await registerNamed(newHandlers(), name, [uri]);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("invalid_redirect_uri");
    expect(await deps().prisma.oAuthClient.findFirst({ where: { name } })).toBeNull();
  });

  it.each([
    "http://localhost:3000/callback",
    "http://127.0.0.1:8080/callback",
    "http://127.1.2.3/callback",
    "http://[::1]:9000/callback",
    "https://client.example/callback",
  ])("accepts %s", async uri => {
    const res = await registerNamed(newHandlers(), `ok-${randomId({ digits: 8 })}`, [uri]);
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("none");
  });

  it("refuses the whole registration when one of several is a remote http URI", async () => {
    const name = `mixed-${randomId({ digits: 8 })}`;
    const res = await registerNamed(newHandlers(), name, [
      "http://localhost:3000/callback",
      "http://client.example/callback",
    ]);
    expect(res.statusCode).toBe(400);
    expect(await deps().prisma.oAuthClient.findFirst({ where: { name } })).toBeNull();
  });

  it("does not change what a client that has a secret may register", async () => {
    const res = await registerNamed(
      newHandlers(),
      `confidential-${randomId({ digits: 8 })}`,
      ["http://client.example/callback"],
      {} as any
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(res.body.client_secret).toEqual(expect.any(String));
  });

  // The rule follows the client that is created, not the one that was asked for: with public clients switched off, a request for
  // "none" is answered with a client that has a secret, and that client is the one it has always been.
  it("follows the client that is created: with public clients off, a request for none gets a secret and the old rule", async () => {
    const res = await registerNamed(
      newHandlers(undefined, () => false),
      `off-${randomId({ digits: 8 })}`,
      ["http://client.example/callback"]
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(res.body.client_secret).toEqual(expect.any(String));
  });
});

describe("registration", () => {
  it("a client that asks for none gets no secret and is answered none", async () => {
    const handlers = newHandlers();
    const res = await register(handlers, { token_endpoint_auth_method: "none" });
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("none");
    expect(res.body).not.toHaveProperty("client_secret");
    expect(res.body).not.toHaveProperty("client_secret_expires_at");
    expect(res.body.client_id).toEqual(expect.any(String));
    expect(res.body.client_id_issued_at).toEqual(expect.any(Number));
    const row = await deps().prisma.oAuthClient.findUnique({ where: { id: res.body.client_id } });
    expect(row!.clientSecretHash).toBe(PUBLIC_CLIENT_MARKER);
  });

  it.each([
    ["no method", {}],
    ["client_secret_post", { token_endpoint_auth_method: "client_secret_post" }],
    ["client_secret_basic, the RFC default some clients send", { token_endpoint_auth_method: "client_secret_basic" }],
    ["an unknown method", { token_endpoint_auth_method: "private_key_jwt" }],
    ["NONE in capitals", { token_endpoint_auth_method: "NONE" }],
  ])("a client that sends %s still gets a secret, as before", async (_label, extra) => {
    const res = await register(newHandlers(), extra);
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(res.body.client_secret).toEqual(expect.any(String));
    expect(res.body.client_secret_expires_at).toBe(0);
    const row = await deps().prisma.oAuthClient.findUnique({ where: { id: res.body.client_id } });
    expect(row!.clientSecretHash).not.toBe(PUBLIC_CLIENT_MARKER);
  });

  it("the discovery document lists both methods", async () => {
    const res = makeRes();
    await newHandlers().authServerMetadata({} as any, res);
    expect(res.body.token_endpoint_auth_methods_supported).toEqual(["client_secret_post", "none"]);
  });
});

describe("a public client at the token endpoint", () => {
  it("exchanges the code and refreshes without any secret", async () => {
    const handlers = newHandlers();
    const { body: reg } = await register(handlers, { token_endpoint_auth_method: "none" });
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const first = await exchange(handlers, { code, code_verifier: verifier, client_id: reg.client_id });
    expect(first.statusCode).toBe(200);
    expect(first.body.access_token).toEqual(expect.any(String));
    expect(first.body.refresh_token).toEqual(expect.any(String));

    const refreshed = makeRes();
    await handlers.token(
      req({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, client_id: reg.client_id }),
      refreshed
    );
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.body.access_token).toEqual(expect.any(String));
  });

  it("still needs the right PKCE verifier: no secret does not mean no proof", async () => {
    const handlers = newHandlers();
    const { body: reg } = await register(handlers, { token_endpoint_auth_method: "none" });
    const { code } = await approveCode(handlers, reg.client_id);
    const wrong = await exchange(handlers, {
      code,
      code_verifier: randomId({ digits: 64, strongRandom: true }),
      client_id: reg.client_id,
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body.error).toBe("invalid_grant");
  });

  it("refuses a refresh token that belongs to another client", async () => {
    const handlers = newHandlers();
    const a = (await register(handlers, { token_endpoint_auth_method: "none" })).body;
    const b = (await register(handlers, { token_endpoint_auth_method: "none" })).body;
    const { code, verifier } = await approveCode(handlers, a.client_id);
    const tokens = await exchange(handlers, { code, code_verifier: verifier, client_id: a.client_id });
    expect(tokens.statusCode).toBe(200);
    const stolen = makeRes();
    await handlers.token(
      req({ grant_type: "refresh_token", refresh_token: tokens.body.refresh_token, client_id: b.client_id }),
      stolen
    );
    expect(stolen.statusCode).toBe(400);
    expect(stolen.body.error).toBe("invalid_grant");
  });

  it("ignores a secret that a public client sends anyway", async () => {
    const handlers = newHandlers();
    const { body: reg } = await register(handlers, { token_endpoint_auth_method: "none" });
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const res = await exchange(handlers, {
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      client_secret: "anything",
    });
    expect(res.statusCode).toBe(200);
  });

  it("refuses an unknown client id", async () => {
    const res = await exchange(newHandlers(), {
      code: "x",
      code_verifier: "v".repeat(43),
      client_id: "does-not-exist",
    });
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toBe("invalid_client");
  });
});

describe("a client that has a secret", () => {
  it("is refused at the code exchange without its secret, with a wrong one, and with the public marker as the secret", async () => {
    const handlers = newHandlers();
    const { body: reg } = await register(handlers);
    for (const secret of [undefined, "wrong-secret", PUBLIC_CLIENT_MARKER, ""]) {
      const { code, verifier } = await approveCode(handlers, reg.client_id);
      const res = await exchange(handlers, {
        code,
        code_verifier: verifier,
        client_id: reg.client_id,
        ...(secret === undefined ? {} : { client_secret: secret }),
      });
      expect(res.statusCode, `secret=${JSON.stringify(secret)}`).toBe(401);
      expect(res.body.error).toBe("invalid_client");
    }
  });

  it("is refused at refresh without its secret, and accepted with it", async () => {
    const handlers = newHandlers();
    const { body: reg } = await register(handlers);
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const tokens = await exchange(handlers, {
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      client_secret: reg.client_secret,
    });
    expect(tokens.statusCode).toBe(200);

    const without = makeRes();
    await handlers.token(
      req({ grant_type: "refresh_token", refresh_token: tokens.body.refresh_token, client_id: reg.client_id }),
      without
    );
    expect(without.statusCode).toBe(401);

    const withSecret = makeRes();
    await handlers.token(
      req({
        grant_type: "refresh_token",
        refresh_token: tokens.body.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }),
      withSecret
    );
    expect(withSecret.statusCode).toBe(200);
  });
});

// ─── Review round 1 (PR 1678): the code is not burned by a failed attempt, and a replayed refresh token is detected ───

const realNow = Date.now.bind(Date);
let clockOffsetMs = 0;
afterEach(() => {
  vi.restoreAllMocks();
  clockOffsetMs = 0;
});

// Moves the clock forward by ms (added to what was already advanced) for everything in the process that reads Date.now().
function advanceClock(ms: number) {
  clockOffsetMs += ms;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
}

// A clock that stands still: Date.now() returns the same value until the test moves it with advance(). advanceClock adds an offset
// to the LIVE clock, so a test with a tight margin (a duplicate 9.7 s after, against a leeway of 10 s) also counts the real time
// the database takes, and fails on a slow runner although the code is right. Freeze it before anything is issued, so that every
// time in the test is the one the test chose.
function freezeClock() {
  let now = realNow() + clockOffsetMs;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return {
    advance(ms: number) {
      now += ms;
    },
  };
}

async function connect(handlers: OAuthHandlers, extra: Record<string, unknown>) {
  const reg = (await register(handlers, extra)).body;
  const { code, verifier, user } = await approveCode(handlers, reg.client_id);
  const tokens = await exchange(handlers, {
    code,
    code_verifier: verifier,
    client_id: reg.client_id,
    ...(reg.client_secret ? { client_secret: reg.client_secret } : {}),
  });
  expect(tokens.statusCode).toBe(200);
  return { reg, user, tokens: tokens.body as { access_token: string; refresh_token: string } };
}

async function refresh(handlers: OAuthHandlers, reg: any, refreshToken: string) {
  const res = makeRes();
  await handlers.token(
    req({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: reg.client_id,
      ...(reg.client_secret ? { client_secret: reg.client_secret } : {}),
    }),
    res
  );
  return res;
}

const tokenRow = (refreshToken: string) =>
  deps().prisma.userApiToken.findUnique({ where: { id: refreshToken.split(":")[0] } });

describe.each([
  ["a public client", { token_endpoint_auth_method: "none" }],
  ["a client that has a secret", {}],
])("a failed code exchange does not burn the code (%s)", (_label, regExtra) => {
  const secretOf = (reg: any) => (reg.client_secret ? { client_secret: reg.client_secret } : {});

  it("wrong PKCE verifier", async () => {
    const handlers = newHandlers();
    const reg = (await register(handlers, regExtra)).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const wrong = await exchange(handlers, {
      code,
      code_verifier: randomId({ digits: 64, strongRandom: true }),
      client_id: reg.client_id,
      ...secretOf(reg),
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body.description ?? wrong.body.error_description).toMatch(/PKCE/);
    const right = await exchange(handlers, {
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      ...secretOf(reg),
    });
    expect(right.statusCode).toBe(200);
  });

  it("wrong redirect_uri", async () => {
    const handlers = newHandlers();
    const reg = (await register(handlers, regExtra)).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const wrong = await exchange(handlers, {
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      redirect_uri: "https://elsewhere.example/cb",
      ...secretOf(reg),
    });
    expect(wrong.statusCode).toBe(400);
    const right = await exchange(handlers, {
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      ...secretOf(reg),
    });
    expect(right.statusCode).toBe(200);
  });

  it("another client presenting the code", async () => {
    const handlers = newHandlers();
    const reg = (await register(handlers, regExtra)).body;
    const other = (await register(handlers, { token_endpoint_auth_method: "none" })).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const stolen = await exchange(handlers, { code, code_verifier: verifier, client_id: other.client_id });
    expect(stolen.statusCode).toBe(400);
    const right = await exchange(handlers, {
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      ...secretOf(reg),
    });
    expect(right.statusCode).toBe(200);
  });

  it("the code is still one-shot after a good exchange", async () => {
    const handlers = newHandlers();
    const reg = (await register(handlers, regExtra)).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const body = { code, code_verifier: verifier, client_id: reg.client_id, ...secretOf(reg) };
    expect((await exchange(handlers, body)).statusCode).toBe(200);
    const again = await exchange(handlers, body);
    expect(again.statusCode).toBe(400);
    expect(again.body.error).toBe("invalid_grant");
  });

  it("of two concurrent good exchanges exactly one wins", async () => {
    const handlers = newHandlers();
    const reg = (await register(handlers, regExtra)).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const body = { code, code_verifier: verifier, client_id: reg.client_id, ...secretOf(reg) };
    const results = await Promise.all([exchange(handlers, body), exchange(handlers, body)]);
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 400]);
  });
});

describe("refresh-token replay on a public client", () => {
  it("a replaced token shown again after the leeway revokes the whole grant, including the newest token", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const t1 = await refresh(handlers, reg, tokens.refresh_token); // the thief (or the client) rotates first
    expect(t1.statusCode).toBe(200);
    advanceClock(60_000);
    const replay = await refresh(handlers, reg, tokens.refresh_token); // the other holder of the old token arrives
    expect(replay.statusCode).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
    expect(replay.body.error_description).toMatch(/revoked/);
    // the newest token is dead too, and nothing of the grant is left in the database
    expect(await tokenRow(t1.body.refresh_token)).toBeNull();
    const after = await refresh(handlers, reg, t1.body.refresh_token);
    expect(after.statusCode).toBe(400);
    expect(
      await deps().prisma.oAuthAccessToken.count({ where: { refreshTokenId: tokens.refresh_token.split(":")[0] } })
    ).toBe(0);
    // and the replay history of the revoked grant is cleaned up too, so no row is left in the kv table
    expect(
      await deps().prisma.kvStoreEntry.findUnique({
        where: { key: "oauth:refresh-replaced:" + tokens.refresh_token.split(":")[0] },
      })
    ).toBeNull();
  });

  it("is detected several rotations later (the last 5 replaced tokens are remembered)", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    let current = tokens.refresh_token;
    for (let i = 0; i < 3; i++) {
      advanceClock(60_000 * (i + 1));
      const next = await refresh(handlers, reg, current);
      expect(next.statusCode).toBe(200);
      current = next.body.refresh_token;
    }
    advanceClock(60_000 * 10);
    const replay = await refresh(handlers, reg, tokens.refresh_token);
    expect(replay.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(current)).toBeNull();
  });

  it("within the leeway it is only a mismatch and nothing is revoked (a second refresh straight after the first)", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const first = await refresh(handlers, reg, tokens.refresh_token);
    expect(first.statusCode).toBe(200);
    const second = await refresh(handlers, reg, tokens.refresh_token); // straight away
    expect(second.statusCode).toBe(400);
    expect(second.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(first.body.refresh_token)).not.toBeNull();
    expect((await refresh(handlers, reg, first.body.refresh_token)).statusCode).toBe(200);
  });

  it("a secret that was never issued is a mismatch and revokes nothing", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const guess = await refresh(handlers, reg, `${tokens.refresh_token.split(":")[0]}:${"x".repeat(48)}`);
    expect(guess.statusCode).toBe(400);
    expect(guess.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(tokens.refresh_token)).not.toBeNull();
    expect((await refresh(handlers, reg, tokens.refresh_token)).statusCode).toBe(200);
  });

  it("after a revocation the client can authorize again and gets a working grant", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    await refresh(handlers, reg, tokens.refresh_token);
    advanceClock(60_000);
    await refresh(handlers, reg, tokens.refresh_token); // replay: revoked
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const again = await exchange(handlers, { code, code_verifier: verifier, client_id: reg.client_id });
    expect(again.statusCode).toBe(200);
    expect((await refresh(handlers, reg, again.body.refresh_token)).statusCode).toBe(200);
  });

  it("a client that has a secret is not affected: a replayed token is a plain mismatch and nothing is revoked", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, {});
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    expect(t1.statusCode).toBe(200);
    advanceClock(60_000);
    const replay = await refresh(handlers, reg, tokens.refresh_token);
    expect(replay.statusCode).toBe(400);
    expect(replay.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(t1.body.refresh_token)).not.toBeNull();
    expect((await refresh(handlers, reg, t1.body.refresh_token)).statusCode).toBe(200);
  });
});

// The tests above use an in-memory KV for the authorization codes. Production uses the Postgres-backed one, so what the code fix
// relies on (a read that does not consume, an atomic consume) is checked against that too.
describe("with the Postgres-backed KV that production uses", () => {
  const pgHandlers = () => newHandlers(new PgKvStore(deps().prisma));

  it("a wrong PKCE verifier does not burn the code, and the code is then used up by the good exchange", async () => {
    const handlers = pgHandlers();
    const reg = (await register(handlers, { token_endpoint_auth_method: "none" })).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const wrong = await exchange(handlers, {
      code,
      code_verifier: randomId({ digits: 64, strongRandom: true }),
      client_id: reg.client_id,
    });
    expect(wrong.statusCode).toBe(400);
    const body = { code, code_verifier: verifier, client_id: reg.client_id };
    expect((await exchange(handlers, body)).statusCode).toBe(200);
    expect((await exchange(handlers, body)).statusCode).toBe(400);
  });

  it("of two concurrent good exchanges exactly one wins", async () => {
    const handlers = pgHandlers();
    const reg = (await register(handlers, { token_endpoint_auth_method: "none" })).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const body = { code, code_verifier: verifier, client_id: reg.client_id };
    const results = await Promise.all([exchange(handlers, body), exchange(handlers, body)]);
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 400]);
  });
});

// ─── Review round 2 (PR 1678): the history is written inside the rotation, and a revocation waits for a rotation in flight ───

describe("replay history and revocation under concurrency", () => {
  const historyKey = (refreshToken: string) => "oauth:refresh-replaced:" + refreshToken.split(":")[0];
  const historyOf = async (refreshToken: string) =>
    ((await deps().prisma.kvStoreEntry.findUnique({ where: { key: historyKey(refreshToken) } }))?.value as any)
      ?.replaced as { hash: string; at: number }[] | undefined;

  it("a rotation that fails after its compare-and-swap leaves no history behind and does not change the token", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const before = await tokenRow(tokens.refresh_token);
    // transactions of this handler fail when the new access token is created, which is after the update and the history write
    const real = deps().prisma as any;
    const failing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: any, ...rest: any[]) =>
          typeof fn !== "function"
            ? target.$transaction(fn, ...rest)
            : target.$transaction(
                (tx: any) =>
                  fn(
                    new Proxy(tx, {
                      get(t, p, r) {
                        if (p !== "oAuthAccessToken") return Reflect.get(t, p, r);
                        return new Proxy(t.oAuthAccessToken, {
                          get(d, m, dr) {
                            if (m === "create") return async () => Promise.reject(new Error("boom"));
                            return Reflect.get(d, m, dr);
                          },
                        });
                      },
                    })
                  ),
                ...rest
              );
      },
    });
    const failingHandlers = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: failing,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    });
    await expect(refresh(failingHandlers, reg, tokens.refresh_token)).rejects.toThrow("boom");
    expect((await tokenRow(tokens.refresh_token))!.hash).toBe(before!.hash);
    expect(await historyOf(tokens.refresh_token)).toBeUndefined();
    expect((await refresh(handlers, reg, tokens.refresh_token)).statusCode).toBe(200); // the token still works
  });

  it("two refreshes of one token sent at once: one wins, the history lists the token once, and replaying it is caught", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const [a, b] = await Promise.all([
      refresh(handlers, reg, tokens.refresh_token),
      refresh(handlers, reg, tokens.refresh_token),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
    const loser = a.statusCode === 200 ? b : a;
    expect(loser.body.error_description).toMatch(/already rotated|mismatch/); // not "expired": the grant is not expired
    const winner = a.statusCode === 200 ? a : b;
    const next = await refresh(handlers, reg, winner.body.refresh_token);
    expect(next.statusCode).toBe(200);
    const history = await historyOf(tokens.refresh_token);
    expect(history).toHaveLength(2);
    expect(new Set(history!.map(h => h.hash)).size).toBe(2);
    advanceClock(60_000);
    const replayOfSecond = await refresh(handlers, reg, winner.body.refresh_token);
    expect(replayOfSecond.body.error_description).toMatch(/revoked/);
  });

  it("a revocation waits for a rotation in flight and then removes the access token that rotation inserted", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const id = tokens.refresh_token.split(":")[0];
    const t1 = await refresh(handlers, reg, tokens.refresh_token); // tokens.refresh_token is now a replaced token
    expect(t1.statusCode).toBe(200);
    advanceClock(60_000); // past the leeway

    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>(r => (locked = r));
    // a rotation in flight: it holds the refresh row (as the update of a rotation does) and inserts its access token later
    const rotation = deps().prisma.$transaction(
      async tx => {
        await tx.userApiToken.update({ where: { id }, data: { lastUsed: new Date() } });
        locked();
        await gate;
        await tx.oAuthAccessToken.create({
          data: { hash: "late", expiresAt: new Date(Date.now() + 3_600_000), refreshTokenId: id },
        });
      },
      { timeout: 60_000 }
    );
    await isLocked;
    const replay = refresh(handlers, reg, tokens.refresh_token); // the replay that revokes the grant
    const state = await Promise.race([
      replay.then(
        () => "finished",
        () => "failed"
      ),
      new Promise(resolve => setTimeout(() => resolve("waiting"), 700)),
    ]);
    expect(state).toBe("waiting");
    release();
    await rotation;
    const done = await replay;
    expect(done.statusCode).toBe(400);
    expect(done.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(t1.body.refresh_token)).toBeNull();
    expect(await deps().prisma.oAuthAccessToken.count({ where: { refreshTokenId: id } })).toBe(0);
  });
});

// ─── Review round 3 (PR 1678): one lock order for every path that rotates or deletes a grant ───

describe("a grant is locked refresh row first on every path", () => {
  const rowId = (refreshToken: string) => refreshToken.split(":")[0];

  // A revocation in flight: it holds the refresh row and goes on to delete the access tokens and the row once released,
  // which is what revokeGrant does. Any other path that took the access tokens first would end up waiting for this one
  // while this one waits for it, and Postgres would abort one of them with a deadlock.
  function revocationInFlight(id: string) {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>(r => (locked = r));
    const done = deps().prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "UserApiToken" WHERE id = ${id} FOR UPDATE`;
        locked();
        await gate;
        await tx.oAuthAccessToken.deleteMany({ where: { refreshTokenId: id } });
        await tx.userApiToken.deleteMany({ where: { id } });
      },
      { timeout: 60_000 }
    );
    return { isLocked, release, done };
  }

  const stillWaiting = (p: Promise<unknown>) =>
    Promise.race([
      p.then(
        () => "finished",
        () => "failed"
      ),
      new Promise(resolve => setTimeout(() => resolve("waiting"), 700)),
    ]);

  it("a code exchange that replaces a grant waits for a revocation of it and does not deadlock with it", async () => {
    const handlers = newHandlers();
    const { reg, tokens, user } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const id = rowId(tokens.refresh_token);
    const second = await approveCode(handlers, reg.client_id, user); // the same user authorizes again: replaces the grant
    const revocation = revocationInFlight(id);
    await revocation.isLocked;
    const exchanged = exchange(handlers, {
      code: second.code,
      code_verifier: second.verifier,
      client_id: reg.client_id,
    });
    expect(await stillWaiting(exchanged)).toBe("waiting");
    revocation.release();
    await revocation.done; // with the old order Postgres aborts one of the two here
    const res = await exchanged;
    expect(res.statusCode).toBe(200);
    expect(await tokenRow(tokens.refresh_token)).toBeNull();
    expect((await refresh(handlers, reg, res.body.refresh_token)).statusCode).toBe(200);
  });

  it("deleting the key by hand waits for a revocation of it, does not deadlock, and does not fail on a row that is gone", async () => {
    const handlers = newHandlers();
    const { tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const id = rowId(tokens.refresh_token);
    const oauth = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: deps().prisma,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    });
    const revocation = revocationInFlight(id);
    await revocation.isLocked;
    const deleting = oauth.deleteUserApiTokenWithMcpCascade(id);
    expect(await stillWaiting(deleting)).toBe("waiting");
    revocation.release();
    await revocation.done;
    await expect(deleting).resolves.toBeUndefined();
    expect(await tokenRow(tokens.refresh_token)).toBeNull();
  });

  it("a second authorization by the same user still replaces the first grant (one grant per user and client)", async () => {
    const handlers = newHandlers();
    const { reg, tokens, user } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const second = await approveCode(handlers, reg.client_id, user);
    const res = await exchange(handlers, {
      code: second.code,
      code_verifier: second.verifier,
      client_id: reg.client_id,
    });
    expect(res.statusCode).toBe(200);
    expect(await tokenRow(tokens.refresh_token)).toBeNull();
    expect((await refresh(handlers, reg, tokens.refresh_token)).statusCode).toBe(400);
    expect((await refresh(handlers, reg, res.body.refresh_token)).statusCode).toBe(200);
  });

  it("deleting the key by hand still removes the grant, its access tokens and the client that is left unused", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const id = rowId(tokens.refresh_token);
    await handlers.deleteUserApiTokenWithMcpCascade(id);
    expect(await tokenRow(tokens.refresh_token)).toBeNull();
    expect(await deps().prisma.oAuthAccessToken.count({ where: { refreshTokenId: id } })).toBe(0);
    expect(await deps().prisma.oAuthClient.findUnique({ where: { id: reg.client_id } })).toBeNull();
  });
});

// ─── Review round 5 (PR 1678): the public-clients switch, and the bounds of the replay detection pinned ───

describe("the public-clients switch", () => {
  const asksForNone = { token_endpoint_auth_method: "none" };

  it("off: a client that asks for none gets a secret and client_secret_post, as before public clients existed", async () => {
    const handlers = newHandlers(memoryKv(), () => false);
    const res = await register(handlers, asksForNone);
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(res.body.client_secret).toEqual(expect.any(String));
    expect(res.body.client_secret_expires_at).toBe(0);
    const row = await deps().prisma.oAuthClient.findUnique({ where: { id: res.body.client_id } });
    expect(row!.clientSecretHash).not.toBe(PUBLIC_CLIENT_MARKER);
  });

  it("off: the discovery document lists only client_secret_post", async () => {
    const res = makeRes();
    await newHandlers(memoryKv(), () => false).authServerMetadata({} as any, res);
    expect(res.body.token_endpoint_auth_methods_supported).toEqual(["client_secret_post"]);
  });

  it("off: a client registered that way is a client with a secret all the way (the secret is required)", async () => {
    const handlers = newHandlers(memoryKv(), () => false);
    const reg = (await register(handlers, asksForNone)).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    const without = await exchange(handlers, { code, code_verifier: verifier, client_id: reg.client_id });
    expect(without.statusCode).toBe(401);
  });

  // A handler built without the setting must not default to the open state: the switch is what keeps public clients off until the release
  // has settled, so a construction that forgets it (a new caller, a test, a build phase where the environment reads as empty) fails closed.
  it("a handler built without the setting is off: no public client is issued and none is advertised", async () => {
    const bare = new OAuthHandlers({
      prisma: deps().prisma,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    });
    const res = await register(bare, asksForNone);
    expect(res.statusCode).toBe(201);
    expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(res.body.client_secret).toEqual(expect.any(String));
    const meta = makeRes();
    await bare.authServerMetadata({} as any, meta);
    expect(meta.body.token_endpoint_auth_methods_supported).toEqual(["client_secret_post"]);
  });

  it("on: public registration and discovery, as before", async () => {
    const handlers = newHandlers(memoryKv(), () => true);
    const res = await register(handlers, asksForNone);
    expect(res.body.token_endpoint_auth_method).toBe("none");
    expect(res.body).not.toHaveProperty("client_secret");
    const meta = makeRes();
    await handlers.authServerMetadata({} as any, meta);
    expect(meta.body.token_endpoint_auth_methods_supported).toEqual(["client_secret_post", "none"]);
  });

  it("it is read on every call, and a public client registered while it was on keeps working after it is turned off", async () => {
    let on = true;
    const handlers = newHandlers(memoryKv(), () => on);
    const { reg, tokens } = await connect(handlers, asksForNone);
    expect(reg.token_endpoint_auth_method).toBe("none");
    on = false;
    expect((await refresh(handlers, reg, tokens.refresh_token)).statusCode).toBe(200); // the token endpoint is not behind it
    const another = await register(handlers, asksForNone);
    expect(another.body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(another.body.client_secret).toEqual(expect.any(String));
  });

  describe("the console wiring (MCP_PUBLIC_CLIENTS_ENABLED)", () => {
    afterEach(() => vi.unstubAllEnvs());
    const mcp = () =>
      new McpServer({ prisma: deps().prisma, kv: memoryKv(), clickhouse: {} as any, pgPool: {} as any });
    const registerVia = async (server: McpServer) => {
      const res = makeRes();
      await server.handleRegister(req({ client_name: "Some client", redirect_uris: [redirect], ...asksForNone }), res);
      return res;
    };

    it("is off when the variable is not set", async () => {
      vi.stubEnv("MCP_PUBLIC_CLIENTS_ENABLED", undefined);
      const res = await registerVia(mcp());
      expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
      expect(res.body.client_secret).toEqual(expect.any(String));
    });

    it.each(["true", "1"])("is on when the variable is %s", async value => {
      vi.stubEnv("MCP_PUBLIC_CLIENTS_ENABLED", value);
      const res = await registerVia(mcp());
      expect(res.body.token_endpoint_auth_method).toBe("none");
      expect(res.body).not.toHaveProperty("client_secret");
    });

    it("an explicit setting given to McpServer wins over the variable", async () => {
      vi.stubEnv("MCP_PUBLIC_CLIENTS_ENABLED", "true");
      const off = new McpServer({
        prisma: deps().prisma,
        kv: memoryKv(),
        clickhouse: {} as any,
        pgPool: {} as any,
        publicClientsEnabled: () => false,
      });
      expect((await registerVia(off)).body.token_endpoint_auth_method).toBe("client_secret_post");
      vi.stubEnv("MCP_PUBLIC_CLIENTS_ENABLED", "false");
      const on = new McpServer({
        prisma: deps().prisma,
        kv: memoryKv(),
        clickhouse: {} as any,
        pgPool: {} as any,
        publicClientsEnabled: () => true,
      });
      expect((await registerVia(on)).body.token_endpoint_auth_method).toBe("none");
    });

    it.each(["false", "0"])("is off when the variable is %s", async value => {
      vi.stubEnv("MCP_PUBLIC_CLIENTS_ENABLED", value);
      const res = await registerVia(mcp());
      expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
    });
  });
});

describe("registration input", () => {
  it.each([5, ["none"], { a: 1 }, true, null])(
    "a token_endpoint_auth_method that is not a string (%j) is ignored, as the base build ignored every unknown field",
    async value => {
      const res = await register(newHandlers(), { token_endpoint_auth_method: value });
      expect(res.statusCode).toBe(201);
      expect(res.body.token_endpoint_auth_method).toBe("client_secret_post");
      expect(res.body.client_secret).toEqual(expect.any(String));
    }
  );
});

describe("the bounds of the replay detection are pinned", () => {
  const key = (refreshToken: string) => "oauth:refresh-replaced:" + refreshToken.split(":")[0];
  const historyRow = (refreshToken: string) =>
    deps().prisma.kvStoreEntry.findUnique({ where: { key: key(refreshToken) } });
  const rotate = async (handlers: OAuthHandlers, reg: any, from: string, steps: number) => {
    const all = [from];
    for (let k = 0; k < steps; k++) {
      advanceClock(60_000);
      const r = await refresh(handlers, reg, all[all.length - 1]);
      expect(r.statusCode).toBe(200);
      all.push(r.body.refresh_token);
    }
    return all;
  };

  it("exactly the last 5 replaced tokens are remembered: the 5th back revokes, the 6th back is a plain mismatch", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const all = await rotate(handlers, reg, tokens.refresh_token, 7); // all[0..6] replaced, all[7] current
    expect(((await historyRow(all[7]))!.value as any).replaced).toHaveLength(5);
    advanceClock(60_000);
    const sixthBack = await refresh(handlers, reg, all[1]);
    expect(sixthBack.statusCode).toBe(400);
    expect(sixthBack.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(all[7])).not.toBeNull(); // nothing was revoked
    const fifthBack = await refresh(handlers, reg, all[2]);
    expect(fifthBack.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(all[7])).toBeNull();
  });

  it("the leeway is 10 seconds: 9 seconds after the replacement is a mismatch, 11 seconds is a revocation", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    advanceClock(9_000);
    const early = await refresh(handlers, reg, tokens.refresh_token);
    expect(early.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(t1.body.refresh_token)).not.toBeNull();
    advanceClock(2_000);
    const late = await refresh(handlers, reg, tokens.refresh_token);
    expect(late.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(t1.body.refresh_token)).toBeNull();
  });

  // PR 1678 review: the leeway is measured from the arrival of the request. The history is read from the database first, and a clock
  // read after that read counts the time the read took against the client: a duplicate that arrives 9.7 s after the replacement
  // and waits 0.5 s for an ordinary read would be 10.2 s old, a replay, and the grant would be revoked, with the token that the
  // request that won was just given.
  it("measures the leeway from the arrival of the request, not after the read of the history", async () => {
    const clock = freezeClock();
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    clock.advance(9_700);
    const real = deps().prisma as any;
    // the history read of this request takes 0.5 s: the clock moves that far while it runs
    const slowHistory = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "kvStoreEntry") return Reflect.get(target, prop, receiver);
        return new Proxy(target.kvStoreEntry, {
          get(d, m, dr) {
            if (m !== "findUnique") return Reflect.get(d, m, dr);
            return (...a: any[]) => {
              clock.advance(500);
              return d.findUnique(...a);
            };
          },
        });
      },
    });
    const slow = new OAuthHandlers({
      prisma: slowHistory,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
      publicClientsEnabled: () => true,
    });
    const duplicate = await refresh(slow, reg, tokens.refresh_token);
    expect(duplicate.statusCode).toBe(400);
    expect(duplicate.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(t1.body.refresh_token)).not.toBeNull();
  });

  // PR 1678 review (second round): the other end of the same measurement. The history records when a token was replaced, and that
  // time is sampled at the start of the rotation. If the rotation itself takes 0.5 s (the quota lookup, the hash update), a
  // duplicate that arrives 9.7 s after the rotation finished is 10.2 s after the recorded time, so it is taken for a replay and
  // the grant is revoked, with the token the winning request was given, although the client is inside the leeway.
  it("measures the leeway from when the replacement finished, not from when the rotation began", async () => {
    const clock = freezeClock();
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const real = deps().prisma as any;
    // the hash update of the rotation takes 0.5 s: the clock moves that far while the rotation runs
    const slowRotation = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: any, ...rest: any[]) =>
          target.$transaction(
            (tx: any) =>
              fn(
                new Proxy(tx, {
                  get(t, p, r) {
                    if (p !== "userApiToken") return Reflect.get(t, p, r);
                    return new Proxy(t.userApiToken, {
                      get(d, m, dr) {
                        if (m !== "updateMany") return Reflect.get(d, m, dr);
                        return (...a: any[]) => {
                          clock.advance(500);
                          return d.updateMany(...a);
                        };
                      },
                    });
                  },
                })
              ),
            ...rest
          );
      },
    });
    const slow = new OAuthHandlers({
      prisma: slowRotation,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
      publicClientsEnabled: () => true,
    });
    const t1 = await refresh(slow, reg, tokens.refresh_token);
    expect(t1.statusCode).toBe(200);
    // the duplicate arrives 9.7 s after the rotation finished
    clock.advance(9_700);
    const duplicate = await refresh(handlers, reg, tokens.refresh_token);
    expect(duplicate.statusCode).toBe(400);
    expect(duplicate.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(t1.body.refresh_token)).not.toBeNull();
  });

  // PR 1678 review: a grant is expired at the instant of its expiry, as its history is (`<=` in readReplaced). With a strict
  // comparison a rotation at that very instant went through and renewed the grant, with a history that held only the token it had
  // just retired, so the tokens replaced earlier were no longer recognised as replays.
  it("refuses a rotation at the exact instant the grant expires, and renews nothing", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const before = await tokenRow(tokens.refresh_token);
    const expiresAt = before!.expiresAt!.getTime();
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    const res = await refresh(handlers, reg, tokens.refresh_token);
    expect(res.statusCode).toBe(400);
    expect(res.body.error_description).toMatch(/expired/);
    const after = await tokenRow(tokens.refresh_token);
    expect(after!.hash).toBe(before!.hash);
    expect(after!.expiresAt!.getTime()).toBe(expiresAt);
    expect(await historyRow(tokens.refresh_token)).toBeNull();
  });

  it("the history expires with the refresh token, and an expired history is not used", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    const row = await historyRow(t1.body.refresh_token);
    const refreshRow = await tokenRow(t1.body.refresh_token);
    expect(row!.expiresAt!.getTime()).toBe(refreshRow!.expiresAt!.getTime());
    // a history row that has expired, before the sweep removed it, does not revoke anything
    await deps().prisma.kvStoreEntry.update({
      where: { key: key(t1.body.refresh_token) },
      data: { expiresAt: new Date(realNow() - 1000) },
    });
    advanceClock(60_000);
    const replay = await refresh(handlers, reg, tokens.refresh_token);
    expect(replay.body.error_description).toMatch(/mismatch/);
    expect(await tokenRow(t1.body.refresh_token)).not.toBeNull();
  });

  it("the history of a grant goes with it when the grant is replaced by a new authorization", async () => {
    const handlers = newHandlers();
    const { reg, user, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    expect(await historyRow(t1.body.refresh_token)).not.toBeNull();
    const again = await approveCode(handlers, reg.client_id, user);
    const reauth = await exchange(handlers, {
      code: again.code,
      code_verifier: again.verifier,
      client_id: reg.client_id,
    });
    expect(reauth.statusCode).toBe(200);
    expect(await tokenRow(t1.body.refresh_token)).toBeNull();
    expect(await historyRow(t1.body.refresh_token)).toBeNull();
  });

  it("the history of a grant goes with it when the key is deleted by hand", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    expect(await historyRow(t1.body.refresh_token)).not.toBeNull();
    await handlers.deleteUserApiTokenWithMcpCascade(t1.body.refresh_token.split(":")[0]);
    expect(await historyRow(t1.body.refresh_token)).toBeNull();
  });
});

describe("a public grant cannot be rotated faster than 5 times in a window", () => {
  const HOUR = 3_600_000;
  const limited = () => newHandlers(memoryKv(), undefined, () => HOUR);
  const none = { token_endpoint_auth_method: "none" };
  const rotateOnce = async (handlers: OAuthHandlers, reg: any, from: string, ms = 10_000) => {
    advanceClock(ms);
    return refresh(handlers, reg, from);
  };
  const rotateFive = async (handlers: OAuthHandlers, reg: any, from: string) => {
    let current = from;
    for (let i = 0; i < 5; i++) {
      const r = await rotateOnce(handlers, reg, current);
      expect(r.statusCode).toBe(200);
      current = r.body.refresh_token;
    }
    return current;
  };

  it("the 6th rotation is refused with a 429 and a Retry-After that says when the oldest replaced token is an hour old", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    const current = await rotateFive(handlers, reg, tokens.refresh_token); // replaced at +10 s, +20 s ... +50 s
    const sixth = await rotateOnce(handlers, reg, current); // at +60 s
    expect(sixth.statusCode).toBe(429);
    expect(sixth.body.error).toBe("too_many_requests");
    // the oldest replaced token was replaced at +10 s, so it is an hour old at +3610 s: 3550 s from now
    expect(Number(sixth.headers["Retry-After"])).toBeGreaterThanOrEqual(3549);
    expect(Number(sixth.headers["Retry-After"])).toBeLessThanOrEqual(3551);
    // refused before anything changed: the same token is still the current one
    expect(await tokenRow(current)).not.toBeNull();
  });

  it("it holds until the oldest replaced token is a full hour old, wherever the hour boundaries fall", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    const current = await rotateFive(handlers, reg, tokens.refresh_token); // replaced at +10 s ... +50 s; now +50 s
    // 12 minutes after the five rotations is where a counter with fixed hourly windows would let the 6th through
    const refusals: number[] = [];
    for (const minutes of [12, 18, 29]) {
      advanceClock(minutes * 60_000); // now +12 min, +30 min, +59 min (all less than an hour after the first replacement)
      refusals.push((await refresh(handlers, reg, current)).statusCode);
    }
    expect(refusals).toEqual([429, 429, 429]);
    advanceClock(31_000); // now an hour and a second after the first replacement at +10 s
    expect((await refresh(handlers, reg, current)).statusCode).toBe(200);
  });

  it("it is allowed again once the oldest replaced token is an hour old, and refusals did not count against it", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    const current = await rotateFive(handlers, reg, tokens.refresh_token);
    for (let i = 0; i < 5; i++) expect((await rotateOnce(handlers, reg, current, 1_000)).statusCode).toBe(429);
    advanceClock(HOUR); // the first replaced token is now more than an hour old
    const next = await refresh(handlers, reg, current);
    expect(next.statusCode).toBe(200);
  });

  it("requests that rotate nothing cost nothing: concurrent duplicates and wrong secrets do not block the next refresh", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    const id = tokens.refresh_token.split(":")[0];
    for (let i = 0; i < 20; i++)
      expect((await refresh(handlers, reg, `${id}:not-the-secret-${i}`)).statusCode).toBe(400);
    const results = await Promise.all(Array.from({ length: 8 }, () => refresh(handlers, reg, tokens.refresh_token)));
    expect(results.filter(r => r.statusCode === 200)).toHaveLength(1); // one rotation
    expect(results.filter(r => r.statusCode === 429)).toHaveLength(0);
    const winner = results.find(r => r.statusCode === 200)!;
    advanceClock(30_000);
    expect((await refresh(handlers, reg, winner.body.refresh_token)).statusCode).toBe(200); // not blocked by the duplicates
  });

  it("a duplicate that loses the race for the 5th rotation is told it was already rotated, not that the grant is over its limit", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    let current = tokens.refresh_token;
    for (let i = 0; i < 4; i++) current = (await rotateOnce(handlers, reg, current)).body.refresh_token; // 4 replaced tokens
    advanceClock(10_000);
    const results = await Promise.all(Array.from({ length: 8 }, () => refresh(handlers, reg, current)));
    expect(results.filter(r => r.statusCode === 200)).toHaveLength(1); // the 5th rotation
    expect(results.filter(r => r.statusCode === 429)).toHaveLength(0);
    for (const r of results.filter(r => r.statusCode !== 200))
      expect(r.body.error_description).toMatch(/rotated|mismatch/);
  });

  it("a duplicate that was already past the secret check when the 5th rotation committed is told it was already rotated, not 429", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    let current = tokens.refresh_token;
    for (let i = 0; i < 4; i++) current = (await rotateOnce(handlers, reg, current)).body.refresh_token; // 4 replaced tokens
    advanceClock(10_000);
    // a second request for the same token, held just before its transaction, after it has passed the secret check
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let reached!: () => void;
    const atGate = new Promise<void>(r => (reached = r));
    const real = deps().prisma as any;
    const held = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return async (...args: any[]) => {
          reached();
          await gate;
          return target.$transaction(...args);
        };
      },
    });
    const duplicate = refresh(
      new OAuthHandlers({
        publicClientsEnabled: () => true,
        prisma: held,
        kv: memoryKv(),
        accessTokenTtlSec: 3600,
        refreshTokenTtlDays: 30,
        refreshLimitWindowMs: () => HOUR,
      }),
      reg,
      current
    );
    await atGate;
    const fifth = await refresh(handlers, reg, current); // the 5th rotation commits: the history now holds 5 young tokens
    expect(fifth.statusCode).toBe(200);
    release();
    const late = await duplicate;
    expect(late.statusCode).toBe(400);
    expect(late.body.error_description).toMatch(/already rotated/);
  });

  it("a request held between its hash read and its history read, while another one makes the 5th rotation, is not told 429", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    let current = tokens.refresh_token;
    for (let i = 0; i < 4; i++) current = (await rotateOnce(handlers, reg, current)).body.refresh_token; // 4 replaced tokens
    advanceClock(10_000);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let reached!: () => void;
    const atGate = new Promise<void>(r => (reached = r));
    const real = deps().prisma as any;
    // the first request: inside its transaction, right after it has read the hash of the grant, it waits
    const held = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: any, ...rest: any[]) =>
          target.$transaction(
            (tx: any) =>
              fn(
                new Proxy(tx, {
                  get(t, p, r) {
                    if (p !== "userApiToken") return Reflect.get(t, p, r);
                    return new Proxy(t.userApiToken, {
                      get(d, m, dr) {
                        if (m !== "findUnique") return Reflect.get(d, m, dr);
                        return async (...a: any[]) => {
                          const value = await d.findUnique(...a);
                          reached();
                          await gate;
                          return value;
                        };
                      },
                    });
                  },
                })
              ),
            ...rest
          );
      },
    });
    const first = refresh(
      new OAuthHandlers({
        publicClientsEnabled: () => true,
        prisma: held,
        kv: memoryKv(),
        accessTokenTtlSec: 3600,
        refreshTokenTtlDays: 30,
        refreshLimitWindowMs: () => HOUR,
      }),
      reg,
      current
    );
    await atGate;
    // the second request for the same token: with the grant locked it waits for the first one; without the lock it would make
    // the 5th rotation right now, and the first one would then read the history it left
    const second = refresh(handlers, reg, current);
    await new Promise(r => setTimeout(r, 700));
    release();
    const statuses = [(await first).statusCode, (await second).statusCode].sort();
    expect(statuses).toEqual([200, 400]); // one rotation, one "already rotated"; never a 429
  });

  it("duplicates racing for the 5th rotation of many grants are always told 400 (already rotated), never 429", async () => {
    const handlers = limited();
    const grants = await Promise.all(
      Array.from({ length: 16 }, async () => {
        const { reg, tokens } = await connect(handlers, none);
        let current = tokens.refresh_token;
        for (let i = 0; i < 4; i++) current = (await refresh(handlers, reg, current)).body.refresh_token; // 4 replaced tokens
        return { reg, current };
      })
    );
    advanceClock(10_000);
    const all = await Promise.all(
      grants.map(async g => Promise.all(Array.from({ length: 6 }, () => refresh(handlers, g.reg, g.current))))
    );
    for (const results of all) {
      expect(results.filter(r => r.statusCode === 200)).toHaveLength(1); // the 5th rotation
      expect(results.filter(r => r.statusCode === 429)).toHaveLength(0); // the others are 400, "already rotated"
    }
  });

  it("a thief that rotates as fast as allowed cannot push the real client's token out of the history within the hour", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    const current = await rotateFive(handlers, reg, tokens.refresh_token);
    expect((await rotateOnce(handlers, reg, current)).statusCode).toBe(429); // the 6th rotation would have evicted the original
    advanceClock(60_000);
    const real = await refresh(handlers, reg, tokens.refresh_token); // the real client comes back with the original token
    expect(real.statusCode).toBe(400);
    expect(real.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(current)).toBeNull(); // and the thief's grant is gone
  });

  it("a replay is still caught while the grant is at its limit", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, none);
    const current = await rotateFive(handlers, reg, tokens.refresh_token);
    expect((await rotateOnce(handlers, reg, current)).statusCode).toBe(429);
    const replay = await refresh(handlers, reg, tokens.refresh_token);
    expect(replay.body.error_description).toMatch(/revoked/);
  });

  it("it is per grant, not per client: two users of the same client each have their own", async () => {
    const handlers = limited();
    const first = await connect(handlers, none);
    const second = await approveCode(handlers, first.reg.client_id); // another user authorizes the same client
    const secondTokens = await exchange(handlers, {
      code: second.code,
      code_verifier: second.verifier,
      client_id: first.reg.client_id,
    });
    expect(secondTokens.statusCode).toBe(200);
    await rotateFive(handlers, first.reg, first.tokens.refresh_token);
    await rotateFive(handlers, first.reg, secondTokens.body.refresh_token); // not shared with the first grant
  });

  it("a client that has a secret is not limited", async () => {
    const handlers = limited();
    const { reg, tokens } = await connect(handlers, {});
    let current = tokens.refresh_token;
    for (let i = 0; i < 8; i++) {
      const r = await rotateOnce(handlers, reg, current);
      expect(r.statusCode).toBe(200);
      current = r.body.refresh_token;
    }
  });

  it("no limit is applied when none is configured", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, none);
    let current = tokens.refresh_token;
    for (let i = 0; i < 8; i++) {
      const r = await rotateOnce(handlers, reg, current);
      expect(r.statusCode).toBe(200);
      current = r.body.refresh_token;
    }
  });

  it("the limit equals the size of the history, so exhausting the history takes longer than the window", () => {
    expect(PUBLIC_CLIENT_REFRESH_LIMIT).toBe(5);
    expect(PUBLIC_CLIENT_REFRESH_WINDOW_MS).toBe(3_600_000);
  });

  describe("the console wiring", () => {
    afterEach(() => vi.unstubAllEnvs());
    const mcp = (extra: Record<string, unknown> = {}) =>
      new McpServer({ prisma: deps().prisma, kv: memoryKv(), clickhouse: {} as any, pgPool: {} as any, ...extra });
    const refreshVia = async (server: McpServer, reg: any, refreshToken: string) => {
      const res = makeRes();
      await server.handleToken(
        req({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: reg.client_id }),
        res
      );
      return res;
    };
    const sixRotations = async (server: McpServer) => {
      const { reg, tokens } = await connect(newHandlers(), none);
      let current = tokens.refresh_token;
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        advanceClock(10_000);
        const r = await refreshVia(server, reg, current);
        statuses.push(r.statusCode);
        if (r.statusCode === 200) current = r.body.refresh_token;
      }
      return statuses;
    };

    it("applies 5 an hour by default", async () => {
      // The default is "on" only when the master switch is not set: `pnpm test` loads .env.local, where a developer may have
      // set MINUTE_RATE_LIMIT_ENABLED=false, and the integration setup leaves the variable as it finds it
      vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", undefined);
      expect(await sixRotations(mcp())).toEqual([200, 200, 200, 200, 200, 429]);
    });

    it("is off when the rate limiter's master switch is off", async () => {
      vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "false");
      expect(await sixRotations(mcp())).toEqual([200, 200, 200, 200, 200, 200]);
    });

    it("an explicit setting given to McpServer wins over the default and the master switch", async () => {
      expect(await sixRotations(mcp({ refreshLimitWindowMs: () => undefined }))).toEqual([
        200, 200, 200, 200, 200, 200,
      ]);
      vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "false");
      expect(await sixRotations(mcp({ refreshLimitWindowMs: () => HOUR }))).toEqual([200, 200, 200, 200, 200, 429]);
    });
  });
});

describe("a real rotation racing a real revocation of the same grant", () => {
  it("never fails with an error and always ends with the grant gone and no access token left", async () => {
    const handlers = newHandlers();
    const grants = await Promise.all(
      Array.from({ length: 24 }, async () => {
        const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
        const t1 = await refresh(handlers, reg, tokens.refresh_token);
        expect(t1.statusCode).toBe(200);
        return { reg, original: tokens.refresh_token, current: t1.body.refresh_token };
      })
    );
    advanceClock(60_000); // the replaced original is now past the leeway: presenting it revokes the grant
    const outcomes = await Promise.all(
      grants.flatMap(g => [
        refresh(handlers, g.reg, g.current), // a rotation with the current secret
        refresh(handlers, g.reg, g.original), // the replay that revokes the grant
      ])
    );
    for (const o of outcomes) expect([200, 400]).toContain(o.statusCode);
    for (const g of grants) {
      const id = g.original.split(":")[0];
      expect(await deps().prisma.userApiToken.findUnique({ where: { id } })).toBeNull();
      expect(await deps().prisma.oAuthAccessToken.count({ where: { refreshTokenId: id } })).toBe(0);
    }
  });
});

describe("editing a grant in the key editor (PATCH /api/user/keys)", () => {
  const day = 86_400_000;
  const none = { token_endpoint_auth_method: "none" };
  // the route authenticates with a key of the user's own, like the key editor's session would
  async function patch(user: any, id: string, body: any) {
    const secret = randomId(24);
    const key = await deps().prisma.userApiToken.create({
      data: { hint: "x***", hash: createHash(secret), userId: user.internalId },
    });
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
    await (keysRoute as any)(
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${key.id}:${secret}` },
        query: { id },
        body,
        cookies: {},
        url: "/",
      },
      res
    );
    return { res };
  }
  const historyKey = (refreshToken: string) => "oauth:refresh-replaced:" + refreshToken.split(":")[0];
  const historyRow = (refreshToken: string) =>
    deps().prisma.kvStoreEntry.findUnique({ where: { key: historyKey(refreshToken) } });

  async function rotatedGrant() {
    const handlers = newHandlers();
    const { reg, user, tokens } = await connect(handlers, none);
    const t1 = await refresh(handlers, reg, tokens.refresh_token); // the first token is now in the history
    expect(t1.statusCode).toBe(200);
    return { handlers, reg, user, original: tokens.refresh_token, current: t1.body.refresh_token as string };
  }

  it("extending the grant extends its history, so a replay long after the last rotation still revokes it", async () => {
    const { handlers, reg, user, original, current } = await rotatedGrant();
    const inAYear = new Date(realNow() + 365 * day);
    const { res } = await patch(user, original.split(":")[0], { expiresAt: inAYear.toISOString() });
    expect(res.statusCode).toBe(200);
    expect((await tokenRow(current))!.expiresAt!.getTime()).toBe(inAYear.getTime());
    expect((await historyRow(original))!.expiresAt!.getTime()).toBe(inAYear.getTime());
    advanceClock(40 * day); // past the 30 days of the last rotation, well inside the grant
    const replay = await refresh(handlers, reg, original);
    expect(replay.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(current)).toBeNull();
  });

  it("setting the grant never to expire sets its history never to expire too", async () => {
    const { handlers, reg, user, original, current } = await rotatedGrant();
    const { res } = await patch(user, original.split(":")[0], { expiresAt: null });
    expect(res.statusCode).toBe(200);
    expect((await tokenRow(current))!.expiresAt).toBeNull();
    expect((await historyRow(original))!.expiresAt).toBeNull();
    advanceClock(200 * day);
    const replay = await refresh(handlers, reg, original);
    expect(replay.body.error_description).toMatch(/revoked/);
  });

  it("shortening the grant leaves its history as it was: the history is only ever extended", async () => {
    const { user, original } = await rotatedGrant();
    const before = await historyRow(original);
    const soon = new Date(realNow() + 5 * day);
    expect((await patch(user, original.split(":")[0], { expiresAt: soon.toISOString() })).res.statusCode).toBe(200);
    expect((await historyRow(original))!.expiresAt!.getTime()).toBe(before!.expiresAt!.getTime());
  });

  it("a history that never expires stays so when the grant is given a date", async () => {
    const { user, original } = await rotatedGrant();
    const id = original.split(":")[0];
    expect((await patch(user, id, { expiresAt: null })).res.statusCode).toBe(200);
    expect((await historyRow(original))!.expiresAt).toBeNull();
    expect((await patch(user, id, { expiresAt: new Date(realNow() + 5 * day).toISOString() })).res.statusCode).toBe(
      200
    );
    expect((await historyRow(original))!.expiresAt).toBeNull();
  });

  it("a grant shortened into the past, cleaned up by the KV sweep and then reactivated still recognises its retired tokens", async () => {
    const { handlers, reg, user, original, current } = await rotatedGrant();
    const id = original.split(":")[0];
    expect((await patch(user, id, { expiresAt: new Date(realNow() - day).toISOString() })).res.statusCode).toBe(200);
    // the real KV cleanup: any mutating KV operation runs it in about 5% of the cases, forced here, and it deletes every
    // expired row
    vi.spyOn(Math, "random").mockReturnValue(0);
    await new PgKvStore(deps().prisma).get("anything");
    await new Promise(r => setTimeout(r, 300));
    vi.spyOn(Math, "random").mockRestore();
    // the owner clears the expiry of the expired grant: the same refresh token works again
    expect((await patch(user, id, { expiresAt: null })).res.statusCode).toBe(200);
    expect((await tokenRow(current))!.expiresAt).toBeNull();
    advanceClock(60_000); // past the leeway
    const replay = await refresh(handlers, reg, original);
    expect(replay.body.error_description).toMatch(/revoked/); // the retired token is still recognised
    expect(await tokenRow(current)).toBeNull();
  });

  // A request held just before its transaction, after it passed the checks that happen outside of it
  function heldBeforeTransaction() {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let reached!: () => void;
    const atGate = new Promise<void>(r => (reached = r));
    const real = deps().prisma as any;
    const held = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return async (...args: any[]) => {
          reached();
          await gate;
          return target.$transaction(...args);
        };
      },
    });
    return { held, release, atGate };
  }

  it.each([
    ["with the rotation limit", () => 3_600_000],
    ["without the rotation limit", undefined],
  ])("a refresh that read a valid grant while the owner expires it does not renew it (%s)", async (_label, window) => {
    const { reg, user, original, current } = await rotatedGrant();
    const id = original.split(":")[0];
    const { held, release, atGate } = heldBeforeTransaction();
    const racing = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: held,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
      ...(window ? { refreshLimitWindowMs: window } : {}),
    });
    const refreshing = refresh(racing, reg, current); // it passes the expiry check, then waits before its transaction
    await atGate;
    const yesterday = new Date(realNow() - day);
    expect((await patch(user, id, { expiresAt: yesterday.toISOString() })).res.statusCode).toBe(200); // the owner expires it
    release();
    const result = await refreshing;
    expect(result.statusCode).toBe(400);
    expect(result.body.error_description).toMatch(/expired/);
    expect((await tokenRow(current))!.expiresAt!.getTime()).toBe(yesterday.getTime()); // and nothing renewed it
  });

  it("a refresh held before its transaction, with the grant at its rotation limit, is told the grant expired when the owner expires it, not 429", async () => {
    const { handlers, reg, user, original, current: first } = await rotatedGrant(); // 1 replaced token
    let current = first;
    for (let i = 0; i < 4; i++) current = (await refresh(handlers, reg, current)).body.refresh_token; // 5 replaced tokens
    const id = original.split(":")[0];
    const { held, release, atGate } = heldBeforeTransaction();
    const racing = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: held,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
      refreshLimitWindowMs: () => 3_600_000,
    });
    const refreshing = refresh(racing, reg, current); // it passes the expiry check, then waits before its transaction
    await atGate;
    const yesterday = new Date(realNow() - day);
    expect((await patch(user, id, { expiresAt: yesterday.toISOString() })).res.statusCode).toBe(200);
    release();
    const result = await refreshing;
    expect(result.statusCode).toBe(400); // not 429: the SDK recovers from invalid_grant, not from a 429
    expect(result.body.error_description).toMatch(/expired/);
    expect((await tokenRow(current))!.expiresAt!.getTime()).toBe(yesterday.getTime());
  });

  // The row lock and the expiry check under it are for every client, not only the public ones: a client with a secret is the only kind
  // that exists while the switch is off, so it is the case that matters first.
  it.each([
    ["a public client, with the rotation limit", () => 3_600_000, true],
    ["a public client, without the rotation limit", undefined, true],
    ["a client that has a secret", undefined, false],
  ])(
    "a refresh that waits for the row while an edit that sets a near expiry holds it past that date does not renew the grant (%s)",
    async (_label, window, isPublic) => {
      const { reg, current } = isPublic
        ? await rotatedGrant()
        : await (async () => {
            const c = await connect(newHandlers(), {});
            expect(c.reg.client_secret).toEqual(expect.any(String));
            return { reg: c.reg, current: c.tokens.refresh_token };
          })();
      const id = current.split(":")[0];
      const handlers = new OAuthHandlers({
        publicClientsEnabled: () => true,
        prisma: deps().prisma,
        kv: memoryKv(),
        accessTokenTtlSec: 3600,
        refreshTokenTtlDays: 30,
        ...(window ? { refreshLimitWindowMs: window } : {}),
      });
      const soon = new Date(realNow() + 1500); // real time: this is about the moment a lock wait ends
      const editing = deps().prisma.$transaction(
        async tx => {
          await tx.userApiToken.update({ where: { id }, data: { expiresAt: soon } });
          await new Promise(r => setTimeout(r, 2500)); // the edit holds the row beyond the date it sets
        },
        { timeout: 15_000 }
      );
      await new Promise(r => setTimeout(r, 300)); // the edit has the row, and the grant is still valid
      const refreshing = refresh(handlers, reg, current); // it reads a valid grant, then waits for the row
      await editing;
      const result = await refreshing;
      expect(result.statusCode).toBe(400);
      expect(result.body.error_description).toMatch(/expired/);
      expect((await tokenRow(current))!.expiresAt!.getTime()).toBe(soon.getTime()); // the owner's date stays
    }
  );

  // With a connection pooler in transaction mode (PgBouncer), the search_path that Prisma sets when it connects can be missing on
  // the backend that serves a later transaction. Prisma's own queries name the schema; a raw query that does not name it then
  // fails with 42P01. Simulated here by a transaction that starts with the default search path.
  function withDefaultSearchPath() {
    const real = deps().prisma as any;
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: any, ...rest: any[]) =>
          typeof fn !== "function"
            ? target.$transaction(fn, ...rest)
            : target.$transaction(async (tx: any) => {
                await tx.$executeRawUnsafe("SET LOCAL search_path TO public");
                return fn(tx);
              }, ...rest);
      },
    });
  }

  it.each([
    ["a public client with the rotation limit", { token_endpoint_auth_method: "none" }, () => 3_600_000],
    ["a public client without the rotation limit", { token_endpoint_auth_method: "none" }, undefined],
    ["a client that has a secret", {}, undefined],
  ])("refreshing works when the transaction has the default search path (%s)", async (_label, regExtra, window) => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, regExtra);
    const pooled = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: withDefaultSearchPath(),
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
      ...(window ? { refreshLimitWindowMs: window } : {}),
    });
    const result = await refresh(pooled, reg, tokens.refresh_token);
    expect(result.statusCode).toBe(200);
  });

  it("the other paths that lock or delete a grant work with the default search path too (revocation, manual delete, re-authorization)", async () => {
    const handlers = newHandlers();
    const { reg, user, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const pooled = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: withDefaultSearchPath(),
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    });
    // a replayed token revokes the grant (the revocation takes the lock)
    const t1 = await refresh(handlers, reg, tokens.refresh_token);
    advanceClock(60_000);
    const replay = await refresh(pooled, reg, tokens.refresh_token);
    expect(replay.body.error_description).toMatch(/revoked/);
    expect(await tokenRow(t1.body.refresh_token)).toBeNull();
    // a new authorization of the same client and user replaces the grant (the exchange takes the lock)
    const again = await approveCode(pooled, reg.client_id, user);
    const reauth = await exchange(pooled, {
      code: again.code,
      code_verifier: again.verifier,
      client_id: reg.client_id,
    });
    expect(reauth.statusCode).toBe(200);
    // deleting the key by hand removes the grant and the client that is left unused (a raw DELETE)
    await pooled.deleteUserApiTokenWithMcpCascade(reauth.body.refresh_token.split(":")[0]);
    expect(await tokenRow(reauth.body.refresh_token)).toBeNull();
    expect(await deps().prisma.oAuthClient.findUnique({ where: { id: reg.client_id } })).toBeNull();
  });

  it("a stale refresh that lost to a rotation is told it was already rotated, even if the owner then expired the grant", async () => {
    const { reg, user, original, current } = await rotatedGrant();
    const id = original.split(":")[0];
    const { held, release, atGate } = heldBeforeTransaction();
    const slow = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: held,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    });
    const stale = refresh(slow, reg, current); // passes the checks, then waits before its transaction
    await atGate;
    const winner = await refresh(newHandlers(), reg, current); // meanwhile the same token is rotated
    expect(winner.statusCode).toBe(200);
    expect((await patch(user, id, { expiresAt: new Date(realNow() - day).toISOString() })).res.statusCode).toBe(200);
    release();
    const result = await stale;
    expect(result.statusCode).toBe(400);
    expect(result.body.error_description).toMatch(/already rotated/);
  });

  it("a KV cleanup that deletes the history just before the edit writes to it does not fail the edit", async () => {
    const { original } = await rotatedGrant();
    const id = original.split(":")[0];
    const real = deps().prisma as any;
    let swept = 0;
    // the edit's one write to the history is an updateMany; right before it runs, the cleanup deletes the row from another connection
    const sweeping = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: any, ...rest: any[]) =>
          target.$transaction(
            (tx: any) =>
              fn(
                new Proxy(tx, {
                  get(t, p, r) {
                    if (p !== "kvStoreEntry") return Reflect.get(t, p, r);
                    return new Proxy(t.kvStoreEntry, {
                      get(d, m, dr) {
                        if (m !== "updateMany") return Reflect.get(d, m, dr);
                        return async (...a: any[]) => {
                          swept += (await real.kvStoreEntry.deleteMany({ where: { key: historyKey(original) } })).count;
                          return d.updateMany(...a);
                        };
                      },
                    });
                  },
                })
              ),
            ...rest
          );
      },
    });
    const handlers = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: sweeping,
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
    });
    const later = new Date(realNow() + 365 * day);
    const updated = await handlers.updateUserApiTokenWithMcpHistory(id, { expiresAt: later });
    // the property is only shown if the hook ran and there was a row to delete: both are asserted
    expect(swept).toBe(1);
    expect(await historyRow(original)).toBeNull();
    expect(updated.expiresAt!.getTime()).toBe(later.getTime());
    expect((await deps().prisma.userApiToken.findUnique({ where: { id } }))!.expiresAt!.getTime()).toBe(
      later.getTime()
    ); // committed
  });

  it("renaming the grant leaves its history alone", async () => {
    const { user, original } = await rotatedGrant();
    // give the history an expiry of its own, so that any write to it would show
    const marker = new Date(realNow() + 12 * day);
    await deps().prisma.kvStoreEntry.update({ where: { key: historyKey(original) }, data: { expiresAt: marker } });
    const { res } = await patch(user, original.split(":")[0], { name: "renamed" });
    expect(res.statusCode).toBe(200);
    expect(res.body.name).toBe("renamed");
    expect((await historyRow(original))!.expiresAt!.getTime()).toBe(marker.getTime());
  });

  it("a grant with no history yet and a key that is not an MCP grant are edited as before", async () => {
    const fresh = await connect(newHandlers(), none); // never rotated: no history row
    const soon = new Date(realNow() + 5 * day);
    const grant = await patch(fresh.user, fresh.tokens.refresh_token.split(":")[0], { expiresAt: soon.toISOString() });
    expect(grant.res.statusCode).toBe(200);
    expect(new Date(grant.res.body.expiresAt).getTime()).toBe(soon.getTime());
    expect(await historyRow(fresh.tokens.refresh_token)).toBeNull(); // nothing was created
    const plain = await ownKey(fresh.user);
    const edited = await patch(fresh.user, plain.id, { name: "plain key", expiresAt: soon.toISOString() });
    expect(edited.res.statusCode).toBe(200);
    expect(edited.res.body.name).toBe("plain key");
    expect(edited.res.body.mcpClientName).toBeNull();
    expect(
      await deps().prisma.kvStoreEntry.findUnique({ where: { key: "oauth:refresh-replaced:" + plain.id } })
    ).toBeNull();
  });

  it("another user's grant is still a 404 and its history is not touched", async () => {
    const { original } = await rotatedGrant();
    const stranger = (await seedWorkspace()).user;
    const before = await historyRow(original);
    const { res } = await patch(stranger, original.split(":")[0], { expiresAt: null });
    expect(res.statusCode).toBe(404);
    expect((await historyRow(original))!.expiresAt!.getTime()).toBe(before!.expiresAt!.getTime());
  });

  // Deleting a key deletes its OAuth client when no grant is left. A code exchange for the same client by another user inserts a
  // grant at the same time. The cleanup's NOT EXISTS reads a snapshot taken when the statement starts, so it cannot see an
  // insert that is not committed yet; the foreign key from a grant to its client is ON DELETE SET NULL, so deleting the client
  // would silently turn the new grant into a row with no client: the bearer check lets a grant with no client in as a Console
  // API key. The cleanup now locks the client row first and reads after it.
  function openGrantInsert(clientId: string, userId: string) {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let inserted!: () => void;
    const wasInserted = new Promise<void>(r => (inserted = r));
    const id = randomId(16);
    const done = deps().prisma.$transaction(
      async tx => {
        await tx.userApiToken.create({
          data: {
            id,
            hint: "n***",
            hash: createHash(randomId(24)),
            userId,
            oauthClientId: clientId,
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        inserted();
        await gate;
      },
      { timeout: 60_000 }
    );
    return { id, release, wasInserted, done };
  }

  it("a key deletion does not detach, or delete the client of, a grant that another exchange has inserted but not committed", async () => {
    const handlers = newHandlers();
    const { reg, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
    const other = (await seedWorkspace()).user;
    const open = openGrantInsert(reg.client_id, other.internalId);
    await open.wasInserted;
    let finished = false;
    const del = handlers
      .deleteUserApiTokenWithMcpCascade(tokens.refresh_token.split(":")[0])
      .then(() => (finished = true));
    await new Promise(r => setTimeout(r, 1000));
    expect(finished).toBe(false); // it waits for the open insert
    open.release();
    await Promise.all([open.done, del]);
    const row = await deps().prisma.userApiToken.findUnique({ where: { id: open.id } });
    expect(row?.oauthClientId).toBe(reg.client_id);
    expect(await deps().prisma.oAuthClient.findUnique({ where: { id: reg.client_id } })).not.toBeNull();
  }, 60_000);

  it("a code exchange that arrives while the cleanup is deleting the client is told the client is gone, and creates no grant", async () => {
    const handlers = newHandlers();
    const reg = (await register(handlers, { token_endpoint_auth_method: "none" })).body;
    const { code, verifier } = await approveCode(handlers, reg.client_id);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let locked!: () => void;
    const wasLocked = new Promise<void>(r => (locked = r));
    // what the cleanup does: lock the client row, then delete it
    const cleanup = deps().prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM newjitsu."OAuthClient" WHERE id = ${reg.client_id} FOR UPDATE`;
        locked();
        await gate;
        await tx.$executeRaw`DELETE FROM newjitsu."OAuthClient" WHERE id = ${reg.client_id}`;
      },
      { timeout: 60_000 }
    );
    await wasLocked;
    let answer: any;
    const exchanged = exchange(handlers, { code, code_verifier: verifier, client_id: reg.client_id }).then(
      r => (answer = r),
      e => (answer = { thrown: String(e).slice(0, 120) })
    );
    await new Promise(r => setTimeout(r, 800));
    expect(answer).toBeUndefined(); // it waits for the client row
    release();
    await Promise.all([cleanup, exchanged]);
    expect(answer.thrown).toBeUndefined();
    expect(answer.statusCode).toBe(400);
    expect(answer.body.error).toBe("invalid_grant");
    expect(await deps().prisma.userApiToken.count({ where: { oauthClientId: reg.client_id } })).toBe(0);
  }, 60_000);

  it("exchanges for one client by several users and the deletion of its first key, all at once, never deadlock or detach a grant", async () => {
    for (let round = 0; round < 3; round++) {
      const handlers = newHandlers();
      const { reg, user, tokens } = await connect(handlers, { token_endpoint_auth_method: "none" });
      // one of the exchanges is by the owner of the grant that is being deleted: it takes that grant's row lock too
      const codes = [await approveCode(handlers, reg.client_id, user)];
      for (let i = 0; i < 4; i++) codes.push(await approveCode(handlers, reg.client_id));
      const first = tokens.refresh_token.split(":")[0];
      const results = await Promise.allSettled([
        handlers.deleteUserApiTokenWithMcpCascade(first),
        ...codes.map(c => exchange(handlers, { code: c.code, code_verifier: c.verifier, client_id: reg.client_id })),
      ]);
      // no error out of the database (a deadlock would be one), and every exchange got an answer
      expect(results.filter(r => r.status === "rejected").map((r: any) => String(r.reason).slice(0, 160))).toEqual([]);
      const answers = results.slice(1).map((r: any) => r.value.statusCode);
      // 401: the cleanup deleted the then-unused client before this exchange looked it up, which is the right answer
      expect(answers.every((c: number) => c === 200 || c === 400 || c === 401)).toBe(true);
      // every grant that was issued is still attached to its client, and the client is there for as long as one exists
      const issued = results
        .slice(1)
        .flatMap((r: any) => (r.value.statusCode === 200 ? [r.value.body.refresh_token.split(":")[0]] : []));
      const rows = await deps().prisma.userApiToken.findMany({ where: { id: { in: issued } } });
      expect(rows.map(r => r.oauthClientId)).toEqual(issued.map(() => reg.client_id));
      expect(!!(await deps().prisma.oAuthClient.findUnique({ where: { id: reg.client_id } }))).toBe(issued.length > 0);
    }
  }, 120_000);

  // A rotation that passes the expiry check just before the grant expires must keep the replay history. The history lives under
  // the grant's own expiry, so a read that happens just after the deadline sees none of it; writing back then would replace the
  // retained hashes with only the one just retired, and a replay of an older token would no longer revoke the grant. Simulated
  // by moving the clock past the expiry when the rotation writes the new secret, which is after the expiry check and before the
  // history is read for the write.
  function clockJumpsAtRotationWrite(ms: number) {
    const real = deps().prisma as any;
    const onTx = (tx: any) =>
      new Proxy(tx, {
        get(t, p, r) {
          if (p !== "userApiToken") return Reflect.get(t, p, r);
          return new Proxy(t.userApiToken, {
            get(k, q, rr) {
              if (q !== "updateMany") return Reflect.get(k, q, rr);
              return (arg: any) => {
                advanceClock(ms);
                return k.updateMany(arg);
              };
            },
          });
        },
      });
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
        return (fn: any, ...rest: any[]) => target.$transaction((tx: any) => fn(onTx(tx)), ...rest);
      },
    });
  }

  it.each([
    ["without the rotation limit", undefined],
    ["with the rotation limit", () => PUBLIC_CLIENT_REFRESH_WINDOW_MS],
  ])("a refresh that crosses the expiry deadline keeps the replay history (%s)", async (_label, window) => {
    const base = newHandlers(undefined, undefined, window);
    const { reg, tokens } = await connect(base, none);
    const t1 = await refresh(base, reg, tokens.refresh_token);
    const t2 = await refresh(base, reg, t1.body.refresh_token);
    expect(t2.statusCode).toBe(200);
    expect(((await historyRow(tokens.refresh_token))!.value as any).replaced).toHaveLength(2);
    // the grant expires in 3 seconds, and so does its history
    const soon = new Date(Date.now() + 3000);
    await deps().prisma.userApiToken.update({
      where: { id: tokens.refresh_token.split(":")[0] },
      data: { expiresAt: soon },
    });
    await deps().prisma.kvStoreEntry.update({
      where: { key: historyKey(tokens.refresh_token) },
      data: { expiresAt: soon },
    });
    const crossing = new OAuthHandlers({
      publicClientsEnabled: () => true,
      prisma: clockJumpsAtRotationWrite(10_000),
      kv: memoryKv(),
      accessTokenTtlSec: 3600,
      refreshTokenTtlDays: 30,
      ...(window ? { refreshLimitWindowMs: window } : {}),
    });
    const t3 = await refresh(crossing, reg, t2.body.refresh_token);
    expect(t3.statusCode).toBe(200);
    expect(((await historyRow(tokens.refresh_token))!.value as any).replaced).toHaveLength(3);
  });

  async function ownKey(user: any) {
    return deps().prisma.userApiToken.create({
      data: { hint: "y***", hash: createHash(randomId(24)), userId: user.internalId },
    });
  }
});
