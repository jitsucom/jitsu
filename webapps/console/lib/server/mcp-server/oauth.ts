import * as crypto from "node:crypto";
import type { NextApiRequest, NextApiResponse } from "next";
import { Prisma } from "@prisma/client";
import type { OAuthClient, PrismaClient } from "@prisma/client";
import { checkHash, createHash, hint, randomId } from "juava";
import { z } from "zod";
import { getServerLog } from "../log";
import { getClientIp, getPublicOrigin } from "../origin";
import { getUser } from "../../api";
import type { KvStore } from "../kv";
import { getRateLimiter, setRateLimitHeaders } from "../rate-limit";
import { getServerEnv } from "../serverEnv";
import { describeRedirect } from "../../shared/oauth-redirect";
import { isPublicClient, OAuthClientsRepo } from "./clients";
import { OAuthCodesRepo } from "./codes";

const log = getServerLog("oauth");

// Refresh-token replay detection for public clients (RFC 9700 §4.14.2). A public client's refresh token is its only
// credential, so a token that was already rotated away and then shows up again means it was copied. The hashes of the last
// few replaced tokens are kept in the `kv` table (no schema change) for as long as a refresh token can live; presenting one
// of them revokes the whole grant, so a thief who refreshed first is cut off as soon as the real client tries to refresh.
// The list is written INSIDE the rotation's transaction, after its compare-and-swap won, so it can never be lost or kept by a
// rotation that did not happen: the row lock taken by that update serializes every rotation of one token. It is read and
// written with Prisma directly (same table the KV store uses) because the KV object cannot join a transaction.
// A replaced token shown again within this many ms of its replacement is the ordinary case of a client that sent two refreshes
// at once, not a theft, so it is refused without revoking anything. (The loser of two refreshes that race is told "already
// rotated, retry" by the compare-and-swap; one that arrives after the winner has finished is told "secret mismatch".)
// Only the last REPLACED_REFRESH_KEEP replaced tokens are remembered: a token that is older than that (more rotations ago) is
// a plain mismatch and revokes nothing. And the revocation cuts off the other holder only once the client authorizes again
// with the same client id, which replaces the grant (one grant per user and client).
const REPLACED_REFRESH_PREFIX = "oauth:refresh-replaced:";
const REPLACED_REFRESH_KEEP = 5;
const REPLACED_REFRESH_LEEWAY_MS = 10_000;

// A replaced token is not forgotten before it is this old: a rotation that would push a younger one out of the history (the
// history holds the last REPLACED_REFRESH_KEEP) is refused with a 429, so a public grant can be rotated at most
// REPLACED_REFRESH_KEEP times in any window. A thief therefore cannot push the real client's token out of the history sooner
// than the window, and a client that refreshes about once an hour (its access token lifetime) shows up with its old token
// before that and triggers the revocation. The rule uses the real timestamps stored with the history, inside the rotation's
// transaction: only committed rotations count, requests that rotate nothing (wrong secrets, a duplicate that lost the
// compare-and-swap, a refusal) cost nothing, and there is no window boundary to straddle.
export const PUBLIC_CLIENT_REFRESH_LIMIT = REPLACED_REFRESH_KEEP;
export const PUBLIC_CLIENT_REFRESH_WINDOW_MS = 60 * 60_000;

type ReplacedRefresh = { hash: string; at: number };

export interface OAuthHandlersDeps {
  prisma: PrismaClient;
  kv: KvStore;
  accessTokenTtlSec: number;
  refreshTokenTtlDays: number;
  /**
   * Whether `/oauth/register` may create public clients (token_endpoint_auth_method "none") and discovery advertises it.
   * Off, a client that asks for "none" gets a secret and `client_secret_post`, exactly as before public clients existed, so
   * a release can go out with public clients dark and be rolled back without stranding any (an old build cannot serve a
   * public client). The token endpoint accepts public clients either way, so clients created while it was on keep working.
   * Read on every call. Defaults to false here as well, so a construction that forgets it does not issue or advertise public clients; the console wires it to MCP_PUBLIC_CLIENTS_ENABLED, which defaults to false.
   */
  publicClientsEnabled?: () => boolean;
  /**
   * How long a replaced token of a public grant is kept in the history at least (see PUBLIC_CLIENT_REFRESH_LIMIT), read on every
   * refresh; undefined means no limit. Defaults to no limit here; the console wires it to the rate limiter's master switch.
   */
  refreshLimitWindowMs?: () => number | undefined;
}

const RegisterBody = z.object({
  client_name: z.string().min(1).max(200),
  redirect_uris: z.array(z.string().url()).min(1).max(10),
  // RFC 7591. Only the exact value "none" (a public client) changes anything. Any other value, including the RFC default
  // "client_secret_basic" that some clients send, is answered as before with a client_secret_post secret, so it must not be
  // rejected here.
  // Read as unknown, like the base build did for every field it did not know: a value that is not a string is ignored.
  token_endpoint_auth_method: z.unknown().optional(),
});

const ApproveBody = z.object({
  client_id: z.string(),
  redirect_uri: z.string().url(),
  code_challenge: z.string().min(1),
  code_challenge_method: z.literal("S256"),
  state: z.string().optional(),
  response_type: z.literal("code"),
  // The user chose read-only access on the consent page
  read_only: z.boolean().optional(),
});

const DenyBody = z.object({
  client_id: z.string(),
  redirect_uri: z.string().url(),
  state: z.string().optional(),
});

// We accept both https: and http: redirect URIs. Restricting http: to loopback
// only (RFC 8252 §8.3) is the ideal, but WHATWG URL returns bracketed IPv6
// hostnames (e.g. "[::1]") making the check fiddly without a dedicated library.
// In practice every MCP client uses a loopback callback anyway, and the real
// security gate is the registered redirect_uri whitelist checked below.
function isSafeRedirectUri(uri: string): boolean {
  try {
    const { protocol } = new URL(uri);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

// A client without a secret has only PKCE between its authorization code and anyone who can read the callback, so the code must
// not travel in the clear: https, or http to this machine (localhost, 127.0.0.0/8, ::1), as the MCP authorization specification
// requires. The same notion of "this machine" as the consent page (describeRedirect), so the two cannot disagree.
function isHttpsOrLoopbackRedirectUri(uri: string): boolean {
  try {
    return new URL(uri).protocol === "https:" || describeRedirect(uri)?.isLocal === true;
  } catch {
    return false;
  }
}

const TokenBodyAuthCode = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string(),
  redirect_uri: z.string().url(),
  code_verifier: z.string().min(43).max(128), // PKCE spec range
  client_id: z.string(),
  client_secret: z.string().optional(), // absent for a public client; verifyCredentials refuses a confidential one without it
});

const TokenBodyRefresh = z.object({
  grant_type: z.literal("refresh_token"),
  refresh_token: z.string(), // "<tokenId>:<secret>" format
  client_id: z.string(),
  client_secret: z.string().optional(), // see above
});

const TokenBody = z.discriminatedUnion("grant_type", [TokenBodyAuthCode, TokenBodyRefresh]);

function verifyPkceS256(verifier: string, challenge: string): boolean {
  const hash = crypto.createHash("sha256").update(verifier).digest("base64url");
  return hash === challenge;
}

function jsonError(res: NextApiResponse, status: number, error: string, description?: string) {
  res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
}

// Parses x-www-form-urlencoded or JSON. Next.js parses both into req.body by
// default, but req.body for form-encoded is a Record<string,string>.
function readBody(req: NextApiRequest): Record<string, unknown> {
  return (req.body as Record<string, unknown>) ?? {};
}

export class OAuthHandlers {
  private readonly clients: OAuthClientsRepo;
  private readonly codes: OAuthCodesRepo;

  constructor(private readonly deps: OAuthHandlersDeps) {
    this.clients = new OAuthClientsRepo(deps.prisma);
    this.codes = new OAuthCodesRepo(deps.kv);
  }

  private publicClientsEnabled(): boolean {
    // fails closed: a construction without the setting does not issue or advertise public clients
    return this.deps.publicClientsEnabled?.() ?? false;
  }

  // ─── Discovery: RFC 8414 ────────────────────────────────────────────────
  authServerMetadata = async (_req: NextApiRequest, res: NextApiResponse) => {
    const base = getPublicOrigin();
    res.status(200).json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: this.publicClientsEnabled()
        ? ["client_secret_post", "none"]
        : ["client_secret_post"],
      scopes_supported: [],
    });
  };

  // ─── Discovery: RFC 9728 (MCP-required) ─────────────────────────────────
  protectedResourceMetadata = async (_req: NextApiRequest, res: NextApiResponse) => {
    const base = getPublicOrigin();
    res.status(200).json({
      resource: base,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
    });
  };

  // ─── DCR: RFC 7591 ──────────────────────────────────────────────────────
  register = async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== "POST") return jsonError(res, 405, "method_not_allowed");

    if (getServerEnv().MINUTE_RATE_LIMIT_ENABLED) {
      const ip = getClientIp(req);
      const rl = await getRateLimiter().check({
        authClass: "ip",
        principal: ip,
        method: "POST",
        bucket: "dcr",
        limit: 200,
        windowMs: 60 * 60_000, // 200 registrations per hour per IP
      });
      setRateLimitHeaders(res, rl);
      if (!rl.allowed) {
        res.setHeader("Retry-After", String(rl.retryAfterSec));
        return jsonError(res, 429, "too_many_requests", "Registration rate limit exceeded. Try again later.");
      }
    }

    const parsed = RegisterBody.safeParse(readBody(req));
    if (!parsed.success) {
      return jsonError(res, 400, "invalid_client_metadata", parsed.error.message);
    }
    // Reject dangerous schemes at registration time so they never enter the
    // whitelist in the first place. Defense in depth — approve/deny also
    // re-check the scheme.
    // The client that will be created decides how strict the redirect URIs must be: with public clients off, a request for "none"
    // gets a client with a secret, and that client keeps the rule it has always had.
    const authMethod =
      this.publicClientsEnabled() && parsed.data.token_endpoint_auth_method === "none" ? "none" : "client_secret_post";
    for (const uri of parsed.data.redirect_uris) {
      if (!isSafeRedirectUri(uri)) {
        return jsonError(res, 400, "invalid_redirect_uri", `unsupported scheme: ${uri}`);
      }
      if (authMethod === "none" && !isHttpsOrLoopbackRedirectUri(uri)) {
        return jsonError(
          res,
          400,
          "invalid_redirect_uri",
          `a client without a secret needs an https redirect URI, or http to localhost: ${uri}`
        );
      }
    }
    try {
      const c = await this.clients.register(parsed.data.client_name, parsed.data.redirect_uris, authMethod);
      // RFC 7591 response shape.
      res.status(201).json({
        client_id: c.clientId,
        // RFC 7591 §3.2.1: client_secret_expires_at is REQUIRED whenever a
        // client_secret is issued, and 0 means "never expires" (ours don't).
        // Omitting it makes strict clients (openid-client, used by Smithery)
        // reject the whole registration with
        // `"client_secret_expires_at" property must be a number`.
        // A public client (token_endpoint_auth_method "none") gets neither field.
        ...(c.clientSecret === undefined ? {} : { client_secret: c.clientSecret, client_secret_expires_at: 0 }),
        client_id_issued_at: Math.floor(c.createdAt.getTime() / 1000),
        client_name: c.name,
        redirect_uris: c.redirectUris,
        token_endpoint_auth_method: c.authMethod,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    } catch (e: any) {
      log.atWarn().withCause(e).log("DCR failed");
      jsonError(res, 400, "invalid_client_metadata", e.message ?? "registration failed");
    }
  };

  // ─── Authorize approval (called from the consent page) ──────────────────
  // The consent page (pages/oauth/authorize.tsx) renders the UI and, on
  // Approve, POSTs here. We mint a one-shot code and return the redirect URL
  // the page should send the browser to. We don't 302 directly because the
  // page wants to render a brief "Redirecting..." state.
  approve = async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== "POST") return jsonError(res, 405, "method_not_allowed");
    const sessionUser = await getUser(res, req);
    if (!sessionUser) return jsonError(res, 401, "unauthenticated");
    // An API key must not be able to approve an OAuth client: the resulting refresh token would be unrestricted and
    // outlive the key.
    if (sessionUser.authType === "bearer")
      return jsonError(res, 403, "forbidden", "API keys cannot approve OAuth clients");
    const parsed = ApproveBody.safeParse(readBody(req));
    if (!parsed.success) {
      return jsonError(res, 400, "invalid_request", parsed.error.message);
    }
    const { client_id, redirect_uri, code_challenge, code_challenge_method, state, read_only } = parsed.data;
    const target = await this.resolveRedirectTarget(client_id, redirect_uri);
    if ("error" in target) return jsonError(res, 400, target.error, target.description);
    const code = await this.codes.issueCode({
      clientId: target.client.id,
      userId: sessionUser.internalId,
      redirectUri: target.redirectUri,
      codeChallenge: code_challenge,
      codeChallengeMethod: code_challenge_method,
      readOnly: read_only === true,
    });
    const url = new URL(target.redirectUri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);
    res.status(200).json({ redirect_to: url.toString() });
  };

  // Symmetric to approve: same server-side validation, no code issued. The
  // browser used to build this redirect itself from query params — that was
  // an open redirect because nothing checked the redirect_uri was registered
  // for the client. Always route deny through the server.
  deny = async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== "POST") return jsonError(res, 405, "method_not_allowed");
    const parsed = DenyBody.safeParse(readBody(req));
    if (!parsed.success) {
      return jsonError(res, 400, "invalid_request", parsed.error.message);
    }
    const { client_id, redirect_uri, state } = parsed.data;
    const target = await this.resolveRedirectTarget(client_id, redirect_uri);
    if ("error" in target) return jsonError(res, 400, target.error, target.description);
    const url = new URL(target.redirectUri);
    url.searchParams.set("error", "access_denied");
    if (state) url.searchParams.set("state", state);
    res.status(200).json({ redirect_to: url.toString() });
  };

  // Shared validation: client must exist, redirect_uri must be in its
  // registered whitelist, and the scheme must be http/https. Either side
  // (approve, deny) calls this before bouncing the browser anywhere.
  private async resolveRedirectTarget(
    clientId: string,
    redirectUri: string
  ): Promise<
    { client: { id: string; redirectUris: string[] }; redirectUri: string } | { error: string; description: string }
  > {
    if (!isSafeRedirectUri(redirectUri)) {
      return { error: "invalid_request", description: "unsafe redirect_uri scheme" };
    }
    const client = await this.clients.findById(clientId);
    if (!client) return { error: "invalid_client", description: "unknown client_id" };
    if (!client.redirectUris.includes(redirectUri)) {
      return { error: "invalid_request", description: "redirect_uri not registered for this client" };
    }
    return { client, redirectUri };
  }

  // ─── Token endpoint: handles both grants ────────────────────────────────
  token = async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== "POST") return jsonError(res, 405, "method_not_allowed");
    const parsed = TokenBody.safeParse(readBody(req));
    if (!parsed.success) {
      return jsonError(res, 400, "invalid_request", parsed.error.message);
    }
    if (parsed.data.grant_type === "authorization_code") {
      return this.tokenFromCode(parsed.data, res);
    }
    return this.tokenFromRefresh(parsed.data, res);
  };

  private async tokenFromCode(body: z.infer<typeof TokenBodyAuthCode>, res: NextApiResponse): Promise<void> {
    const client = await this.clients.verifyCredentials(body.client_id, body.client_secret);
    if (!client) return jsonError(res, 401, "invalid_client");

    // Check the code's binding and the PKCE proof BEFORE using the code up, so a request that fails them (wrong verifier,
    // wrong redirect, another client's id) does not burn the real client's code. A public client is identified by its id
    // alone, so anyone who knew a code could otherwise make the real exchange fail.
    const peeked = await this.codes.peekCode(body.code);
    if (!peeked) return jsonError(res, 400, "invalid_grant", "code expired or already used");
    if (peeked.clientId !== client.id) {
      return jsonError(res, 400, "invalid_grant", "code does not belong to client");
    }
    if (peeked.redirectUri !== body.redirect_uri) {
      return jsonError(res, 400, "invalid_grant", "redirect_uri mismatch");
    }
    if (!verifyPkceS256(body.code_verifier, peeked.codeChallenge)) {
      return jsonError(res, 400, "invalid_grant", "PKCE verification failed");
    }
    // The atomic consume is still what makes the code one-shot: of two concurrent valid exchanges, only one gets it.
    const codePayload = await this.codes.consumeCode(body.code);
    if (!codePayload) return jsonError(res, 400, "invalid_grant", "code expired or already used");

    // 1:1 enforcement: drop any prior refresh tokens (+ their access tokens)
    // for this user+client. Advisory lock serializes concurrent code exchanges
    // for the same user+client so both can't see prior=[] and both create tokens.
    const issued = await this.deps.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${client.id + ":" + codePayload.userId}))`;
      const prior = await tx.userApiToken.findMany({
        where: { oauthClientId: client.id, userId: codePayload.userId },
        select: { id: true },
      });
      // Lock order of every path that rotates or deletes a grant: the refresh row first, then its access tokens.
      const lockedPrior = await this.lockRefreshRows(
        tx,
        prior.map(t => t.id)
      );
      if (lockedPrior.length) {
        await tx.oAuthAccessToken.deleteMany({
          where: { refreshTokenId: { in: lockedPrior } },
        });
        await tx.userApiToken.deleteMany({ where: { id: { in: lockedPrior } } });
        // the replay history of a grant that is replaced goes with it
        await tx.kvStoreEntry.deleteMany({
          where: { key: { in: lockedPrior.map(id => REPLACED_REFRESH_PREFIX + id) } },
        });
      }
      // Same order as the cleanup that deletes an unused client: the grant rows first, then the client row. Taking it shared
      // makes the cleanup wait for this grant, and tells this exchange if the client was deleted while it waited.
      const clientRow = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM newjitsu."OAuthClient" WHERE id = ${client.id} FOR SHARE`;
      if (!clientRow.length) return null;
      return this.createTokenPair(tx, client, codePayload.userId, codePayload.readOnly === true);
    });
    if (!issued) return jsonError(res, 400, "invalid_grant", "client no longer exists");

    res.status(200).json(issued);
  }

  private async tokenFromRefresh(body: z.infer<typeof TokenBodyRefresh>, res: NextApiResponse): Promise<void> {
    // When the request arrived, read before any database work: the replay check below compares it with the time a token was
    // replaced, and a clock read after the reads of this request would count the time they took against the client (a duplicate
    // that arrives inside the leeway and waits for an ordinary read would be revoked as a replay).
    const arrivedAt = Date.now();
    const client = await this.clients.verifyCredentials(body.client_id, body.client_secret);
    if (!client) return jsonError(res, 401, "invalid_client");

    const [refreshId, refreshSecret] = body.refresh_token.split(":");
    if (!refreshId || !refreshSecret) {
      return jsonError(res, 400, "invalid_grant", "malformed refresh_token");
    }
    const refresh = await this.deps.prisma.userApiToken.findUnique({ where: { id: refreshId } });
    if (!refresh || refresh.oauthClientId !== client.id) {
      return jsonError(res, 400, "invalid_grant", "refresh token unknown for this client");
    }
    // A grant is expired at the instant of its expiry, like its history (readReplaced): `<=`, not `<`
    if (refresh.expiresAt && refresh.expiresAt.getTime() <= Date.now()) {
      return jsonError(res, 400, "invalid_grant", "refresh token expired");
    }
    if (!checkHash(refresh.hash, refreshSecret)) {
      // A secret that was never issued is just a mismatch. One that WAS issued and has been rotated away is a replay: only a
      // public client is checked, because a confidential client's token is useless without its client secret too.
      if (isPublicClient(client) && (await this.isReplacedRefreshSecret(refresh.id, refreshSecret, arrivedAt))) {
        await this.revokeGrant(refresh.id);
        log
          .atWarn()
          .log(
            `Refresh token reuse by public OAuth client ${client.id} (user ${refresh.userId}, refresh token ${refresh.id}): the grant was revoked`
          );
        return jsonError(
          res,
          400,
          "invalid_grant",
          "refresh token was already used, the authorization has been revoked: authorize again"
        );
      }
      return jsonError(res, 400, "invalid_grant", "refresh token secret mismatch");
    }

    const trackReplays = isPublicClient(client);

    // Public clients: a rotation that would push a replaced token younger than this out of the history is refused (see above).
    const keepWindowMs = trackReplays ? this.deps.refreshLimitWindowMs?.() : undefined;

    // Rotation: replace the secret on the same row (id stays so /user UI is
    // stable). CAS on the current hash prevents two concurrent rotations both
    // succeeding — the second updateMany sees count=0 and we return null.
    const newRefreshSecret = randomId({ digits: 48, strongRandom: true });
    const issued = await this.deps.prisma.$transaction(async tx => {
      // Take the row lock first, for every client: it is the same lock the update below takes, and everything is decided under it,
      // with the time read after it was obtained. Without it (1) the hash and the history are read by two statements that can see
      // different committed states (Read Committed), so a duplicate that read the old hash just before the winner committed could
      // read the winner's history, see it full of young tokens and answer 429, where it must answer 400 "already rotated" (the MCP
      // SDK recovers from invalid_grant, not from a 429); and (2) a time read before the lock is stale after waiting for it: an
      // edit that sets an expiry date and holds the row past it would be overwritten by this rotation, which would renew the
      // grant. The loser of two rotations waits here for the winner's commit and then sees all of it.
      if (!(await this.lockRefreshRows(tx, [refresh.id])).length) return null;
      const current = await tx.userApiToken.findUnique({
        where: { id: refresh.id },
        select: { hash: true, expiresAt: true },
      });
      if (current?.hash !== refresh.hash) return null; // a concurrent rotation already consumed this token
      // One reading of the clock for everything below. The history lives under the grant's own expiry: a grant that is still
      // valid at this reading has a history that is too, but a second reading taken a few milliseconds later can fall after the
      // deadline, read the history as gone, and write back only the hash just retired.
      const now = Date.now();
      const newExpiresAt = new Date(now + this.deps.refreshTokenTtlDays * 86400 * 1000);
      // The owner may have expired the grant after the check above and before this lock; the hash does not show that. It is
      // answered before the quota: a 429 is not an error the MCP SDK recovers from, "expired" (invalid_grant) is.
      if (current.expiresAt && current.expiresAt.getTime() <= now) return { expired: true as const };
      if (keepWindowMs) {
        const known = await this.readReplaced(tx, refresh.id, now);
        const oldest = known.length >= REPLACED_REFRESH_KEEP ? known[known.length - 1] : undefined; // the list is newest first
        if (oldest && Date.now() - oldest.at < keepWindowMs) {
          return { retryAfterSec: Math.max(1, Math.ceil((oldest.at + keepWindowMs - Date.now()) / 1000)) };
        }
      }
      // Rotation: replace the secret on the same row. The row is locked and its hash and expiry were just read, so this update
      // cannot miss; the hash condition stays as a guard.
      const rotated = await tx.userApiToken.updateMany({
        where: { id: refresh.id, hash: refresh.hash },
        data: { hash: createHash(newRefreshSecret), expiresAt: newExpiresAt, lastUsed: new Date() },
      });
      if (rotated.count === 0) return null;
      if (trackReplays) {
        // The update above holds the row lock, so no other rotation of this token can write the list until this commits.
        const before = await this.readReplaced(tx, refresh.id, now);
        // The time the token was replaced is read here, after the quota lookup and the hash update, and not taken from `now`
        // (read when the rotation began, and kept for the expiry checks, which must use one reading). The leeway of a duplicate is
        // measured from this time, and a rotation that took half a second would otherwise start it half a second too early.
        const retiredAt = Date.now();
        const replaced = [{ hash: refresh.hash, at: retiredAt }, ...before.filter(r => r.hash !== refresh.hash)].slice(
          0,
          REPLACED_REFRESH_KEEP
        );
        const key = REPLACED_REFRESH_PREFIX + refresh.id;
        await tx.kvStoreEntry.upsert({
          where: { key },
          create: { key, value: { replaced } as never, expiresAt: newExpiresAt },
          update: { value: { replaced } as never, expiresAt: newExpiresAt },
        });
      }
      await tx.oAuthAccessToken.deleteMany({ where: { refreshTokenId: refresh.id } });
      const accessSecret = randomId({ digits: 48, strongRandom: true });
      const accessExpires = new Date(Date.now() + this.deps.accessTokenTtlSec * 1000);
      const access = await tx.oAuthAccessToken.create({
        data: { hash: createHash(accessSecret), expiresAt: accessExpires, refreshTokenId: refresh.id },
      });
      return {
        access_token: `${access.id}:${accessSecret}`,
        refresh_token: `${refresh.id}:${newRefreshSecret}`,
        token_type: "Bearer" as const,
        expires_in: this.deps.accessTokenTtlSec,
      };
    });
    if (!issued) return jsonError(res, 400, "invalid_grant", "refresh token already rotated, please retry");
    if ("expired" in issued) return jsonError(res, 400, "invalid_grant", "refresh token expired");
    if ("retryAfterSec" in issued) {
      res.setHeader("Retry-After", String(issued.retryAfterSec));
      return jsonError(res, 429, "too_many_requests", "Too many refreshes of this authorization. Try again later.");
    }
    res.status(200).json(issued);
  }

  private async readReplaced(
    db: Prisma.TransactionClient,
    refreshId: string,
    now = Date.now()
  ): Promise<ReplacedRefresh[]> {
    const row = await db.kvStoreEntry.findUnique({ where: { key: REPLACED_REFRESH_PREFIX + refreshId } });
    if (!row || (row.expiresAt && row.expiresAt.getTime() <= now)) return [];
    return (row.value as { replaced?: ReplacedRefresh[] } | null)?.replaced ?? [];
  }

  // True when the secret is one that was issued, has been rotated away, and is shown again after the leeway.
  // `arrivedAt` is when the request arrived: the leeway is measured from there, not from after the read of the history.
  private async isReplacedRefreshSecret(refreshId: string, secret: string, arrivedAt: number): Promise<boolean> {
    const match = (await this.readReplaced(this.deps.prisma, refreshId, arrivedAt)).find(r =>
      checkHash(r.hash, secret)
    );
    return !!match && arrivedAt - match.at > REPLACED_REFRESH_LEEWAY_MS;
  }

  // Locks refresh rows (in id order, so two transactions that lock several of them cannot wait on each other) and returns
  // the ids that still exist. Every path that rotates or deletes a grant takes this lock first and touches the access tokens
  // only afterwards; a path that deleted the access tokens first could wait for a row another one held while holding rows
  // that one needed, and Postgres would abort one of them with a deadlock.
  // The table is named with its schema, like every other raw query of the console: behind a connection pooler in transaction mode
  // (PgBouncer) the search_path that Prisma sets when it connects can be missing on the backend that serves this transaction.
  private async lockRefreshRows(tx: Prisma.TransactionClient, ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM newjitsu."UserApiToken" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
    );
    return rows.map(r => r.id);
  }

  // Removes the refresh token and its access tokens: the client has to go through the consent screen again.
  private async revokeGrant(refreshId: string): Promise<void> {
    await this.deps.prisma.$transaction(async tx => {
      // Lock the refresh row first, the same row lock a rotation takes with its update, so a revocation and a rotation of
      // this token run one after the other. Without it the delete below can miss an access token that a concurrent rotation
      // inserts after the delete's snapshot, and deleting the refresh row then fails on the foreign key.
      await this.lockRefreshRows(tx, [refreshId]);
      await tx.oAuthAccessToken.deleteMany({ where: { refreshTokenId: refreshId } });
      await tx.userApiToken.deleteMany({ where: { id: refreshId } });
      await tx.kvStoreEntry.deleteMany({ where: { key: REPLACED_REFRESH_PREFIX + refreshId } });
    });
  }

  // Shared between fresh authorize and (in theory) future grant types.
  private async createTokenPair(tx: Prisma.TransactionClient, client: OAuthClient, userId: string, readOnly = false) {
    const refreshSecret = randomId({ digits: 48, strongRandom: true });
    const refreshExpiresAt = new Date(Date.now() + this.deps.refreshTokenTtlDays * 86400 * 1000);
    const refresh = await tx.userApiToken.create({
      data: {
        userId,
        hash: createHash(refreshSecret),
        hint: hint(refreshSecret),
        name: client.name,
        oauthClientId: client.id,
        expiresAt: refreshExpiresAt,
        // read-only access is the analyst role: it can read everything and change nothing
        role: readOnly ? "analyst" : null,
      },
    });
    const accessSecret = randomId({ digits: 48, strongRandom: true });
    const accessExpiresAt = new Date(Date.now() + this.deps.accessTokenTtlSec * 1000);
    const access = await tx.oAuthAccessToken.create({
      data: {
        hash: createHash(accessSecret),
        expiresAt: accessExpiresAt,
        refreshTokenId: refresh.id,
      },
    });
    return {
      access_token: `${access.id}:${accessSecret}`,
      refresh_token: `${refresh.id}:${refreshSecret}`,
      token_type: "Bearer" as const,
      expires_in: this.deps.accessTokenTtlSec,
    };
  }

  // Called from the PATCH /api/user/keys handler. A plain update for any key. For an MCP grant whose expiry is edited, the replay
  // history is EXTENDED to the new expiry in the same transaction (to never, when the grant is set never to expire): it is kept
  // for as long as the grant can be refreshed, so a grant that is extended would otherwise outlive its history, and a replayed
  // token would then be a plain mismatch that leaves the grant active. It is never shortened: an owner can shorten a grant and
  // later clear its expiry to reactivate the same refresh token, and a history cut short in between would have been deleted by
  // the KV cleanup of expired rows. The update takes the row lock first, so it runs one after the other with a rotation of the
  // same grant, which writes both expiries too.
  updateUserApiTokenWithMcpHistory = async (
    refreshTokenId: string,
    data: { name?: string | null; expiresAt?: Date | null }
  ) =>
    this.deps.prisma.$transaction(async tx => {
      const updated = await tx.userApiToken.update({
        where: { id: refreshTokenId },
        data,
        include: { oauthClient: { select: { name: true } } },
      });
      if (updated.oauthClientId && Object.prototype.hasOwnProperty.call(data, "expiresAt")) {
        // One conditional statement: the KV cleanup of expired rows runs outside of this transaction and can delete the row at
        // any moment, so a read followed by an update could fail on a row that is gone. A history that never expires stays so
        // (a null expiry is neither "not null" nor "before" any date); otherwise it only moves to a later date, or to never.
        await tx.kvStoreEntry.updateMany({
          where:
            updated.expiresAt === null
              ? { key: REPLACED_REFRESH_PREFIX + refreshTokenId, expiresAt: { not: null } }
              : { key: REPLACED_REFRESH_PREFIX + refreshTokenId, expiresAt: { lt: updated.expiresAt } },
          data: { expiresAt: updated.expiresAt },
        });
      }
      return updated;
    });

  // Called from the DELETE /api/user/keys handler for every key delete.
  // For non-MCP tokens (oauthClientId null) this is a plain delete; for MCP
  // tokens it also nukes the access tokens and the OAuthClient row, in the
  // correct order to satisfy FKs. One method = one place to read = one
  // place to update when the model changes.
  deleteUserApiTokenWithMcpCascade = async (refreshTokenId: string): Promise<void> => {
    await this.deps.prisma.$transaction(async tx => {
      const token = await tx.userApiToken.findUnique({
        where: { id: refreshTokenId },
        select: { id: true, oauthClientId: true },
      });
      if (!token) return;
      if (token.oauthClientId) {
        // Same lock order as every other path that deletes or rotates a grant: the refresh row first. If a revocation or an
        // exchange removed the row while this waited for the lock, there is nothing left to delete.
        if (!(await this.lockRefreshRows(tx, [token.id])).length) return;
        // Order matters: access tokens FK → UserApiToken; UserApiToken FK → OAuthClient.
        await tx.oAuthAccessToken.deleteMany({ where: { refreshTokenId: token.id } });
        await tx.userApiToken.delete({ where: { id: token.id } });
        await tx.kvStoreEntry.deleteMany({ where: { key: REPLACED_REFRESH_PREFIX + token.id } });
        // Guarded delete: remove the OAuthClient only when no UserApiToken rows
        // still reference it. A plain count-then-delete races with concurrent
        // token issuance, so we use a single DELETE ... WHERE NOT EXISTS to make
        // it atomic. Prisma doesn't support subquery filters, so raw SQL here.
        // The client row is locked first, as its own statement: the DELETE below then starts after every grant insert that
        // holds the client row (a code exchange for another user) has committed, and its NOT EXISTS sees that grant. Without
        // it the DELETE reads a snapshot taken before the insert commits, deletes the client, and the foreign key (ON DELETE
        // SET NULL) detaches the new grant from its client, which the bearer check in lib/api.ts then accepts as an API key.
        await tx.$queryRaw`SELECT id FROM newjitsu."OAuthClient" WHERE id = ${token.oauthClientId} FOR UPDATE`;
        await tx.$executeRaw`
          DELETE FROM newjitsu."OAuthClient"
          WHERE id = ${token.oauthClientId}
            AND NOT EXISTS (
              SELECT 1 FROM newjitsu."UserApiToken"
              WHERE "oauthClientId" = ${token.oauthClientId}
            )`;
      } else {
        await tx.userApiToken.delete({ where: { id: token.id } });
      }
    });
  };
}
