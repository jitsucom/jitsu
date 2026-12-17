import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash as nodeHash } from "node:crypto";
import { createHash } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import tokenRoute from "../../pages/api/mcp/oauth/token";
import mcpRoute from "../../pages/api/mcp/[transport]";
import { getRateLimiter } from "../../lib/server/rate-limit";
import { beginAuthAttempt, withAuthRateLimit } from "../../lib/server/rate-limit/auth";
import { parseErrorResponse } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  ServerError,
  TemporarilyUnavailableError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";

// Failed attempts at the OAuth token endpoint and at the MCP endpoint were not counted anywhere: the limiter ran only after
// authentication, or not at all. These tests call the real route handlers over a real database.

function request(ip: string, extra: Record<string, unknown> = {}) {
  return {
    method: "POST",
    url: "/api/mcp/test",
    query: {},
    body: {},
    headers: { "x-real-ip": ip },
    socket: { remoteAddress: "127.0.0.1" },
    ...extra,
  } as any;
}

function makeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, any>,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: any) {
      this.headers[name] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    send(payload: any) {
      return this.json(payload);
    },
    end() {
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
  };
  return res;
}

async function call(handler: (req: any, res: any) => unknown, req: any) {
  const res = makeRes();
  await handler(req, res);
  return res;
}

const badToken = (ip: string) =>
  request(ip, {
    body: { grant_type: "refresh_token", refresh_token: "a:b", client_id: "no-such-client", client_secret: "wrong" },
  });
const badBearer = (ip: string, authorization = "Bearer nosuchtoken:wrongsecret") =>
  request(ip, { headers: { "x-real-ip": ip, authorization } });

// the counter the failed attempts of an address are recorded in
const failedOpts = (ip: string) => ({
  authClass: "ip" as const,
  principal: nodeHash("sha256").update(ip).digest("hex"),
  method: "POST" as const,
  bucket: "auth-failed-mcp",
  limit: 3,
  windowMs: 60_000,
});

async function seedApiKey(secret: string) {
  const { user } = await seedWorkspace();
  const token = await deps().prisma.userApiToken.create({
    data: { hint: secret.slice(0, 3) + "***", hash: createHash(secret), userId: user.internalId },
  });
  return `${token.id}:${secret}`;
}

// The counters are per minute: the clock stands still in the middle of the current minute, so that no test depends on where
// in the minute it happens to run. It is taken from the real clock, not a fixed date: the database removes counters whose
// expiry has passed by ITS clock, so a frozen date in the past would let a cleanup delete the rows of a running test.
let windowStart = 0;
beforeEach(() => {
  windowStart = Math.floor(Date.now() / 60_000) * 60_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(windowStart + 30_000);
  // the tests tell clients apart by X-Real-IP; a developer's own setting of it must not decide whether they pass
  vi.stubEnv("AUTH_TRUST_X_REAL_IP", "true");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("POST /api/mcp/oauth/token", () => {
  it("counts every attempt per IP and answers 429 with Retry-After past the budget", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const statuses: number[] = [];
    let blocked: any;
    for (let i = 0; i < 6; i++) {
      const res = await call(tokenRoute, badToken("198.51.100.10"));
      statuses.push(res.statusCode);
      if (res.statusCode === 429) blocked = res;
    }
    expect(statuses).toEqual([401, 401, 401, 429, 429, 429]);
    expect(Number(blocked.headers["Retry-After"])).toBeGreaterThan(0);
    // an OAuth error code, not the console's sign-in code: see the test below
    expect(blocked.body.error).toBe("too_many_requests");
    expect(blocked.body.error_description).toEqual(expect.any(String));
    // another address has its own budget
    expect((await call(tokenRoute, badToken("198.51.100.11"))).statusCode).toBe(401);
  });

  // An OAuth client parses the body of a failed token request into an error class. An unknown code becomes a ServerError, which
  // the MCP SDK swallows during a refresh and then starts a new browser authorization: a throttled client would be pushed into
  // a new login instead of backing off. A known code is re-thrown, so the client can wait.
  it("answers the 429 with an OAuth error code the MCP SDK acts on, so a throttled refresh backs off", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    let blocked: any;
    for (let i = 0; i < 3; i++) blocked = await call(tokenRoute, badToken("198.51.100.50"));
    expect(blocked.statusCode).toBe(429);
    const parsed = await parseErrorResponse(JSON.stringify(blocked.body));
    expect(parsed).toBeInstanceOf(TooManyRequestsError);
    // control: what the SDK makes of the code this endpoint used to send, which is the case it swallows
    const before = await parseErrorResponse(JSON.stringify({ error: "rate_limit_exceeded", message: "x" }));
    expect(before).toBeInstanceOf(ServerError);
    expect(before).not.toBeInstanceOf(TooManyRequestsError);
  });

  it("answers 503 with an OAuth error code when the counters cannot be read, so a client waits instead of signing in again", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    await deps().prisma.$executeRawUnsafe('ALTER TABLE newjitsu."RateLimitCounter" RENAME TO "RateLimitCounterHidden"');
    try {
      const res = await call(tokenRoute, badToken("198.51.100.54"));
      expect(res.statusCode).toBe(503);
      expect(await parseErrorResponse(JSON.stringify(res.body))).toBeInstanceOf(TemporarilyUnavailableError);
    } finally {
      await deps().prisma.$executeRawUnsafe(
        'ALTER TABLE newjitsu."RateLimitCounterHidden" RENAME TO "RateLimitCounter"'
      );
    }
  });

  // The token endpoint answers only POST. A GET, HEAD or OPTIONS guesses nothing, so it must not use up the budget that a real
  // refresh or code exchange from the same address depends on.
  it("does not charge the token budget for methods the endpoint refuses with 405", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    const ip = "198.51.100.55";
    for (const method of ["GET", "HEAD", "OPTIONS", "GET", "GET"]) {
      const res = await call(tokenRoute, { ...badToken(ip), method });
      expect(res.statusCode, method).toBe(405);
    }
    // the budget of 2 is whole: a first failed POST is a 401, not a 429
    expect((await call(tokenRoute, badToken(ip))).statusCode).toBe(401);
  });

  it("charges the address the request comes from when X-Real-IP is not trusted", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    // a caller that reaches the console directly picks the address it is charged to, one new value per request
    const rotating = (i: number) => badToken(`198.51.100.${100 + i}`);
    vi.stubEnv("AUTH_TRUST_X_REAL_IP", "true");
    for (let i = 0; i < 4; i++) expect((await call(tokenRoute, rotating(i))).statusCode).toBe(401);
    vi.stubEnv("AUTH_TRUST_X_REAL_IP", "false");
    const statuses: number[] = [];
    for (let i = 10; i < 14; i++) statuses.push((await call(tokenRoute, rotating(i))).statusCode);
    expect(statuses).toEqual([401, 401, 429, 429]);
  });

  it("does not share the budget with sign-in attempts", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    const ip = "198.51.100.12";
    // the counter sign-in attempts of this address use: withAuthRateLimit keys it by a plain SHA-256 of the address (juava's
    // createHash is salted with a new random value on every call, so it would seed a counter nobody reads)
    const principal = nodeHash("sha256").update(ip).digest("hex");
    for (let i = 0; i < 4; i++) {
      await getRateLimiter().check({
        authClass: "ip",
        principal,
        method: "POST",
        bucket: "auth-login",
        limit: 2,
        windowMs: 60_000,
      });
    }
    // the sign-in budget of this address is used up: a request to the login bucket is refused
    const signIn = withAuthRateLimit((_req, res) => res.status(401).json({ error: "invalid credentials" }), {
      bucket: "login",
    });
    expect((await call(signIn, badToken(ip))).statusCode).toBe(429);
    // and the token endpoint does not share it
    expect((await call(tokenRoute, badToken(ip))).statusCode).toBe(401);
  });

  it("does nothing when the limiter is switched off", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "false");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "1");
    for (let i = 0; i < 4; i++) {
      expect((await call(tokenRoute, badToken("198.51.100.13"))).statusCode).toBe(401);
    }
  });
});

describe("the MCP endpoint", () => {
  it("counts failed bearer attempts per IP and answers 429 with Retry-After past the budget", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const statuses: number[] = [];
    let blocked: any;
    for (let i = 0; i < 6; i++) {
      const res = await call(mcpRoute, badBearer("198.51.100.20"));
      statuses.push(res.statusCode);
      if (res.statusCode === 429) blocked = res;
    }
    expect(statuses).toEqual([401, 401, 401, 429, 429, 429]);
    expect(Number(blocked.headers["Retry-After"])).toBeGreaterThan(0);
    expect(blocked.body.error).toBe("rate_limit_exceeded");
    expect((await call(mcpRoute, badBearer("198.51.100.21"))).statusCode).toBe(401);
  });

  it("answers a request from an IPv6 address with a zone like any other, not with a server error", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    expect((await call(mcpRoute, badBearer("fe80::1%eth0"))).statusCode).toBe(401);
    expect((await call(tokenRoute, badToken("fe80::1%eth0"))).statusCode).toBe(401);
  });

  // A request without a token in the `tokenId:secret` shape looks nothing up and guesses nothing. It is the first step of MCP
  // OAuth discovery: the 401 with the pointer to the OAuth metadata is what tells a client where to authenticate, so an address
  // must get it however much it has used up, and it must not use up the budget of the requests that follow.
  it("answers a request without a usable token with 401 and neither counts nor refuses it", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    const ip = "198.51.100.22";
    const unusable = [undefined, "Bearer", "Bearer malformed", "Bearer :secret", "Bearer id:", "Basic dXNlcjpwYXNz"];
    for (const authorization of [...unusable, ...unusable]) {
      const req = request(ip, { headers: { "x-real-ip": ip, ...(authorization ? { authorization } : {}) } });
      const res = await call(mcpRoute, req);
      expect(res.statusCode, String(authorization)).toBe(401);
      expect(res.headers["WWW-Authenticate"], String(authorization)).toContain("resource_metadata");
    }
    // none of them was counted: the budget of 2 is whole, and a token-shaped failure is still the first
    expect((await call(mcpRoute, badBearer(ip))).statusCode).toBe(401);
    expect((await call(mcpRoute, badBearer(ip))).statusCode).toBe(401);
    expect((await call(mcpRoute, badBearer(ip))).statusCode).toBe(429);
    // the address is spent, and the discovery request is still answered with the pointer, not refused
    const spent = await call(mcpRoute, request(ip, { headers: { "x-real-ip": ip } }));
    expect(spent.statusCode).toBe(401);
    expect(spent.headers["WWW-Authenticate"]).toContain("resource_metadata");
  });

  // What the budget still does to a valid token from an address that has used it up with token-shaped failures. Pinned as it is,
  // not as it should be: whether such a request should be admitted is an open decision.
  it("refuses even a valid token from an address that used its budget up on token-shaped failures", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    const ip = "198.51.100.51";
    const bearer = await seedApiKey("validsecret-295-spent");
    expect((await call(mcpRoute, badBearer(ip))).statusCode).toBe(401);
    expect((await call(mcpRoute, badBearer(ip))).statusCode).toBe(401);
    expect((await call(mcpRoute, badBearer(ip, `Bearer ${bearer}`))).statusCode).toBe(429);
    // control: the same token from an address that has not used anything up authenticates
    const fresh = await call(mcpRoute, badBearer("198.51.100.52", `Bearer ${bearer}`));
    expect(fresh.statusCode).not.toBe(429);
    expect(fresh.statusCode).not.toBe(401);
  });

  it("counts an expired access token as a failed attempt: a client gets the 401 that tells it to refresh", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    const ip = "198.51.100.53";
    const { user } = await seedWorkspace();
    const refresh = await deps().prisma.userApiToken.create({
      data: { hint: "r***", hash: createHash("refresh-secret-295"), userId: user.internalId },
    });
    const access = await deps().prisma.oAuthAccessToken.create({
      data: {
        hash: createHash("access-secret-295"),
        expiresAt: new Date(Date.now() - 60_000),
        refreshTokenId: refresh.id,
      },
    });
    const expired = badBearer(ip, `Bearer ${access.id}:access-secret-295`);
    const first = await call(mcpRoute, expired);
    expect(first.statusCode).toBe(401);
    expect(first.body.error).toBe("expired_token");
    expect((await call(mcpRoute, badBearer(ip, `Bearer ${access.id}:access-secret-295`))).statusCode).toBe(401);
    // two expired tokens used the budget of 2 up: the next request is refused
    expect((await call(mcpRoute, badBearer(ip, `Bearer ${access.id}:access-secret-295`))).statusCode).toBe(429);
  });

  it("does not count requests that authenticate, however many there are", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const ip = "198.51.100.23";
    const bearer = await seedApiKey("validsecret-295");
    for (let i = 0; i < 12; i++) {
      const res = await call(mcpRoute, badBearer(ip, `Bearer ${bearer}`));
      expect(res.statusCode, `valid request ${i}`).not.toBe(429);
      expect(res.statusCode, `valid request ${i}`).not.toBe(401);
    }
    // nothing was counted against the address: a failure is still answered, not refused
    expect((await call(mcpRoute, badBearer(ip))).statusCode).toBe(401);
  });

  it("does not let a burst of parallel failures past the budget before the first one is counted", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const ip = "198.51.100.26";
    const results = await Promise.all(Array.from({ length: 30 }, () => call(mcpRoute, badBearer(ip))));
    const statuses = results.map(r => r.statusCode);
    // the budget is 3 failures: no more than 3 of the 30 reach the token check, and the rest are refused at once. Requests
    // that are refused still hold a place while they are decided, so a burst may admit fewer than 3, never more
    const admitted = statuses.filter(s => s === 401).length;
    expect(admitted).toBeGreaterThanOrEqual(1);
    expect(admitted).toBeLessThanOrEqual(3);
    expect(statuses.filter(s => s === 429).length).toBe(30 - admitted);
    expect(Number(results.find(r => r.statusCode === 429).headers["Retry-After"])).toBeGreaterThan(0);
    // exactly the admitted failures are counted
    const counter = await deps().prisma.rateLimitCounter.findFirst({
      where: { bucketKey: `ip:${nodeHash("sha256").update(ip).digest("hex")}:auth-failed-mcp` },
    });
    expect(counter?.count).toBe(admitted);
    // another address is not affected
    expect((await call(mcpRoute, badBearer("198.51.100.27"))).statusCode).toBe(401);
  });

  it("refuses a request at once, without reading the counter, when the checks in flight fill the budget", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const ip = "198.51.100.28";
    const peek = vi.spyOn(getRateLimiter(), "peek");
    const held: Awaited<ReturnType<typeof beginAuthAttempt>>[] = [];
    for (let i = 0; i < 3; i++) held.push(await beginAuthAttempt(badBearer(ip), makeRes()));
    expect(held.every(Boolean)).toBe(true);
    expect(peek).toHaveBeenCalledTimes(3);
    // the fourth cannot fit even with nothing recorded: no query for it
    const refused = makeRes();
    expect(await beginAuthAttempt(badBearer(ip), refused)).toBeUndefined();
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["Retry-After"])).toBe(1);
    expect(peek).toHaveBeenCalledTimes(3);
    // a refused request holds no place: once one check is over the next one is admitted
    held[0]!.release();
    const next = await beginAuthAttempt(badBearer(ip), makeRes());
    expect(next).toBeDefined();
    expect(peek).toHaveBeenCalledTimes(4);
    next!.release();
    held.slice(1).forEach(attempt => attempt!.release());
  });

  it("does not refuse a request for checks that ended while its counter was being read", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const ip = "198.51.100.29";
    const limiter = getRateLimiter();
    const first = (await beginAuthAttempt(badBearer(ip), makeRes()))!;
    const second = (await beginAuthAttempt(badBearer(ip), makeRes()))!;
    const original = limiter.peek.bind(limiter);
    let reads = 0;
    vi.spyOn(limiter, "peek").mockImplementation(async (opts, pending) => {
      reads++;
      // both earlier checks end, and record their failure, after the request counted them as in flight and before the read
      if (reads === 1) {
        await first.recordFailure();
        first.release();
        await second.recordFailure();
        second.release();
      }
      return original(opts, pending);
    });
    // two failures are recorded and nothing is in flight: one more fits in a budget of 3
    const res = makeRes();
    const attempt = await beginAuthAttempt(badBearer(ip), res);
    expect(res.statusCode, "refused for checks that had already ended").toBe(200);
    expect(attempt).toBeDefined();
    expect(reads).toBe(2);
    attempt!.release();
    // and when the recorded failures use the budget up, it is still refused after the second read
    const full = (await beginAuthAttempt(badBearer(ip), makeRes()))!;
    await full.recordFailure();
    full.release();
    const refused = makeRes();
    expect(await beginAuthAttempt(badBearer(ip), refused)).toBeUndefined();
    expect(refused.statusCode).toBe(429);
  });

  it("does not read the counter again when the recorded failures already use the budget up", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "3");
    const ip = "198.51.100.31";
    const limiter = getRateLimiter();
    const first = (await beginAuthAttempt(badBearer(ip), makeRes()))!;
    const second = (await beginAuthAttempt(badBearer(ip), makeRes()))!;
    // the budget is used up by recorded failures, while the two checks above are still in flight
    for (let i = 0; i < 3; i++) await limiter.check(failedOpts(ip));
    const original = limiter.peek.bind(limiter);
    let reads = 0;
    vi.spyOn(limiter, "peek").mockImplementation(async (opts, pending) => {
      reads++;
      // the two checks end while the counter is read; releasing them cannot make room, the failures are recorded
      if (reads === 1) {
        first.release();
        second.release();
      }
      return original(opts, pending);
    });
    const res = makeRes();
    expect(await beginAuthAttempt(badBearer(ip), res)).toBeUndefined();
    expect(res.statusCode).toBe(429);
    expect(reads, "counter reads for one refused request").toBe(1);
  });

  it("does nothing when the limiter is switched off", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "false");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "1");
    for (let i = 0; i < 4; i++) {
      expect((await call(mcpRoute, badBearer("198.51.100.24"))).statusCode).toBe(401);
    }
  });

  it("refuses with 503 when the counters cannot be read, and never reaches authentication", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    await deps().prisma.$executeRawUnsafe('ALTER TABLE newjitsu."RateLimitCounter" RENAME TO "RateLimitCounterHidden"');
    try {
      const res = await call(mcpRoute, badBearer("198.51.100.25"));
      expect(res.statusCode).toBe(503);
      expect(res.headers["Retry-After"]).toBe("5");
    } finally {
      await deps().prisma.$executeRawUnsafe(
        'ALTER TABLE newjitsu."RateLimitCounterHidden" RENAME TO "RateLimitCounter"'
      );
    }
  });
});

describe("a read-only deployment", () => {
  // a canary pinned read-only can share the production database: it must neither read nor write the counters of production
  // A check is admitted while the console is writable and then waits on the database for the credential lookup. If maintenance
  // starts in that time, its 401 must not write a counter row: the database may be read-only or shared with production.
  it("writes no counter for a failure that ends after the console went read-only", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    const ip = "198.51.100.56";
    const before = await deps().prisma.rateLimitCounter.count();
    const attempt = await beginAuthAttempt(badBearer(ip), makeRes());
    expect(attempt).toBeDefined();
    vi.stubEnv("JITSU_CONSOLE_READ_ONLY", "true");
    try {
      await attempt!.recordFailure();
    } finally {
      attempt!.release();
    }
    expect(await deps().prisma.rateLimitCounter.count()).toBe(before);
  });

  it("neither limits nor writes counters at the token endpoint and the MCP endpoint", async () => {
    vi.stubEnv("MINUTE_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("AUTH_ATTEMPT_RATE_LIMIT", "2");
    vi.stubEnv("JITSU_CONSOLE_READ_ONLY", "true");
    const ip = "198.51.100.30";
    const before = await deps().prisma.rateLimitCounter.count();
    for (let i = 0; i < 5; i++) {
      expect((await call(mcpRoute, badBearer(ip))).statusCode, `mcp ${i}`).toBe(401);
      expect((await call(tokenRoute, badToken(ip))).statusCode, `token ${i}`).not.toBe(429);
    }
    expect(await deps().prisma.rateLimitCounter.count()).toBe(before);
  });
});

describe("the limiter's peek", () => {
  const opts = {
    authClass: "ip" as const,
    principal: "peek-test",
    method: "POST" as const,
    bucket: "peek-bucket",
    limit: 2,
    windowMs: 60_000,
  };

  it("reads a counter without changing it, and refuses once one more failure would not fit", async () => {
    const limiter = getRateLimiter() as any;
    expect((await limiter.peek(opts)).allowed).toBe(true);
    expect((await limiter.peek(opts)).remaining).toBe(2);
    await limiter.check(opts);
    expect((await limiter.peek(opts)).allowed).toBe(true);
    await limiter.check(opts);
    // two failures are counted and the budget is two: the next one is refused
    const over = await limiter.peek(opts);
    expect(over.allowed).toBe(false);
    expect(over.retryAfterSec).toBeGreaterThan(0);
    // peeking again does not move it
    expect((await limiter.peek(opts)).allowed).toBe(false);
    expect(
      await deps().prisma.rateLimitCounter.findFirst({ where: { bucketKey: "ip:peek-test:peek-bucket" } })
    ).toMatchObject({ count: 2 });
  });

  it("decides at the time the read returns, when the minute moves on during it", async () => {
    const limiter = getRateLimiter() as any;
    const own = { ...opts, principal: "peek-late", bucket: "peek-late-bucket", limit: 3 };
    // 2 failures in the previous minute and 1 in this one: one more fits from 30 s into the minute on
    vi.setSystemTime(windowStart - 30_000);
    await limiter.check(own);
    await limiter.check(own);
    vi.setSystemTime(windowStart + 29_990);
    await limiter.check(own);
    // the read starts at 29.990 s and returns at 30.010 s
    const query = vi.spyOn(deps().prisma, "$queryRaw");
    query.mockImplementationOnce((async (...args: any[]) => {
      const rows = await (deps().prisma as any).constructor.prototype.$queryRaw.apply(deps().prisma, args);
      vi.setSystemTime(windowStart + 30_010);
      return rows;
    }) as any);
    const result = await limiter.peek(own, 1);
    query.mockRestore();
    // one check in flight refuses; the recorded failures alone no longer do
    expect(result.allowed).toBe(false);
    expect(result.blockedByRecorded).toBe(false);
  });

  it("counts the checks in flight against the budget", async () => {
    const limiter = getRateLimiter() as any;
    const own = { ...opts, principal: "peek-pending" };
    await limiter.check(own);
    expect((await limiter.peek(own, 0)).allowed).toBe(true);
    expect((await limiter.peek(own, 1)).allowed).toBe(false);
  });

  it("gives a Retry-After at which the address is admitted again, and not a second sooner", async () => {
    const limiter = getRateLimiter() as any;
    // 59 failures in this minute and 2 in the previous one, 10 s into the minute (the case a reviewer worked out)
    const big = { ...opts, principal: "peek-retry", bucket: "peek-retry-bucket", limit: 60 };
    const key = "ip:peek-retry:peek-retry-bucket";
    const expiresAt = new Date(windowStart + 600_000);
    await deps().prisma.rateLimitCounter.create({
      data: { bucketKey: key, windowStart: new Date(windowStart), count: 59, expiresAt },
    });
    await deps().prisma.rateLimitCounter.create({
      data: { bucketKey: key, windowStart: new Date(windowStart - 60_000), count: 2, expiresAt },
    });
    const at = (offsetMs: number) => vi.setSystemTime(windowStart + 10_000 + offsetMs);
    at(0);
    const refused = await limiter.peek(big);
    expect(refused.allowed).toBe(false);
    const wait = refused.retryAfterSec;
    expect(wait).toBeGreaterThan(0);
    at((wait - 1) * 1000);
    expect((await limiter.peek(big)).allowed, "one second before Retry-After").toBe(false);
    at(wait * 1000);
    expect((await limiter.peek(big)).allowed, "at Retry-After").toBe(true);
  });
});
