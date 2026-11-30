import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { OAuthHandlers } from "../../lib/server/mcp-server/oauth";
import { PUBLIC_CLIENT_MARKER } from "../../lib/server/mcp-server/clients";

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

function newHandlers() {
  return new OAuthHandlers({ prisma: deps().prisma, kv: memoryKv(), accessTokenTtlSec: 3600, refreshTokenTtlDays: 30 });
}

async function register(handlers: OAuthHandlers, extra: Record<string, unknown> = {}) {
  const res = makeRes();
  await handlers.register(req({ client_name: "Some client", redirect_uris: [redirect], ...extra }), res);
  return res;
}

// Registers a client, approves it as a signed-in user and returns the authorization code with its PKCE verifier.
async function approveCode(handlers: OAuthHandlers, clientId: string) {
  const { user } = await seedWorkspace();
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
  return { code, verifier };
}

async function exchange(handlers: OAuthHandlers, body: Record<string, unknown>) {
  const res = makeRes();
  await handlers.token(req({ grant_type: "authorization_code", redirect_uri: redirect, ...body }), res);
  return res;
}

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
