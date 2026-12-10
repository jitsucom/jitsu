import { beforeEach, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../../lib/server/log", () => {
  // the real logger writes the message and the message of the cause into the same line, so the cause is kept with it
  const chain: any = {
    cause: undefined as any,
    withCause: (e: any) => {
      chain.cause = e;
      return chain;
    },
    log: (message: string) => {
      logged.lines.push(String(message) + (chain.cause ? ` | cause: ${chain.cause?.message}` : ""));
      chain.cause = undefined;
    },
  };
  const logger = { atDebug: () => chain, atInfo: () => chain, atWarn: () => chain, atError: () => chain };
  return { getServerLog: () => logger };
});
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));
vi.mock("next-auth", () => ({ getServerSession: async () => null }));
import { z } from "zod";
import { createRoute } from "../../lib/api";
import { ApiError } from "../../lib/shared/errors";

beforeEach(() => {
  logged.lines.length = 0;
});

function response() {
  const res: any = { statusCode: 200, headers: {} as Record<string, string> };
  res.status = (code: number) => ((res.statusCode = code), res);
  res.setHeader = (name: string, value: string) => ((res.headers[name] = value), res);
  res.json = (body: unknown) => ((res.body = body), res);
  res.send = (body: unknown) => ((res.body = body), res);
  res.end = () => res;
  return res;
}

// A failing request is logged with its URL, and some failures put it into the error message that is also sent back. The query string
// can hold a credential (`__unsafe_token=keyId:secret`), so only the path may reach the log, the error and the answer. Each case
// below reaches a different place that writes the url, through the real handler; the sites that need a rate limiter are covered by
// the source guard in loggable-url.test.ts.
// The POST routes below are synthetic: they opt out of the maintenance and read-only gate (allowDuringMaintenance), so that the tests reach
// the parsing of the request whatever the environment of the run (JITSU_CONSOLE_READ_ONLY, an active maintenance window).
const SECRET = "secretvalue456";
const url = `/api/probe?__unsafe_token=keyid123:${SECRET}`;

const cases: [string, (route: ReturnType<typeof createRoute>) => any, any][] = [
  [
    "a handler that throws",
    r =>
      r.GET({ auth: false }).handler(async () => {
        throw new Error("boom");
      }),
    { method: "GET", query: {} },
  ],
  [
    "a handler that throws an ApiError",
    r =>
      r.GET({ auth: false }).handler(async () => {
        throw new ApiError("nope", { status: 400, responseObject: { reason: "x" } });
      }),
    { method: "GET", query: {} },
  ],
  [
    "a query that does not match its schema",
    r => r.GET({ auth: false, query: z.object({ n: z.coerce.number() }) }).handler(async () => ({ ok: true })),
    { method: "GET", query: { n: "not-a-number" } },
  ],
  [
    "a body that does not match its schema",
    r =>
      r
        .POST({ auth: false, allowDuringMaintenance: true, body: z.object({ a: z.string() }) })
        .handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: { a: 1 } },
  ],
  [
    "a body that is not JSON",
    r => r.POST({ auth: false, allowDuringMaintenance: true }).handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: "this is { not json" },
  ],
  [
    "an answer that does not match its schema",
    r => r.GET({ auth: false, result: z.object({ ok: z.boolean() }) }).handler(async () => ({ ok: "yes" } as any)),
    { method: "GET", query: {} },
  ],
];

it.each(cases)(
  "does not write the query string of a failed request to the log or the answer: %s",
  async (_name, build, partial) => {
    const handler = build(createRoute()).toNextApiHandler();
    const res = response();
    await handler({ url, headers: {}, cookies: {}, ...partial } as any, res);
    const logs = logged.lines.join("\n");
    // the failure did reach a place that writes the url: the path is there
    expect(logs + JSON.stringify(res.body ?? "")).toContain("/api/probe");
    for (const out of [logs, JSON.stringify(res.body ?? "")]) {
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain("__unsafe_token");
    }
  }
);

// A request body can hold a secret too (a password, a token, a credential of a destination), and the error handler used to write the
// body of a request that failed validation into the log, through the `responseObject` of the error, or the start of it through the
// message of the JSON parser. The answer to the caller may repeat what the caller sent; the log may not.
const BODY_SECRET = "bodysecret789";
const bodyCases: [string, (route: ReturnType<typeof createRoute>) => any, any][] = [
  [
    "a typed body that does not match its schema",
    r =>
      r
        .POST({ auth: false, allowDuringMaintenance: true, body: z.object({ a: z.string() }) })
        .handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: { a: 1, password: BODY_SECRET } },
  ],
  [
    "a typed body that is a string and not JSON",
    r =>
      r
        .POST({ auth: false, allowDuringMaintenance: true, body: z.object({ a: z.string() }) })
        .handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: `${BODY_SECRET} is { not json` },
  ],
  [
    "an untyped body that is not JSON",
    r => r.POST({ auth: false, allowDuringMaintenance: true }).handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: `${BODY_SECRET} is { not json` },
  ],
  [
    "an error with a status of its own that carries the body",
    r =>
      r.POST({ auth: false, allowDuringMaintenance: true }).handler(async ({ body }) => {
        throw new ApiError("refused", { status: 422, responseObject: { body } });
      }),
    { method: "POST", query: {}, body: { password: BODY_SECRET } },
  ],
  [
    "an error that carries the object it validated, and a zod error that repeats a refused value",
    r =>
      r.POST({ auth: false, allowDuringMaintenance: true }).handler(async () => {
        throw new ApiError("Failed to validate schema of destination", {
          responseObject: {
            object: { credentials: { password: BODY_SECRET } },
            error: z.enum(["a", "b"]).safeParse(BODY_SECRET).error,
          },
        });
      }),
    { method: "POST", query: {}, body: { x: 1 } },
  ],
  [
    "a typed body whose value is refused by an enum",
    r =>
      r
        .POST({ auth: false, allowDuringMaintenance: true, body: z.object({ kind: z.enum(["a", "b"]) }) })
        .handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: { kind: BODY_SECRET } },
  ],
];

it.each(bodyCases)("does not write the body of a failed request to the log: %s", async (_name, build, partial) => {
  const handler = build(createRoute()).toNextApiHandler();
  await handler({ url: "/api/probe", headers: {}, cookies: {}, ...partial } as any, response());
  const logs = logged.lines.join("\n");
  // the failure was logged (the path is there), and the body is not
  expect(logs).toContain("/api/probe");
  // not the secret, and not its first characters either: the message of a JSON parser quotes the start of what it could not read
  expect(logs).not.toContain(BODY_SECRET.slice(0, 6));
});

// A body that is not JSON used to be answered through the generic branch of the error handler: HTTP 500 with `error`, `details` and
// `stackArray`. JITSU-321 answers it as what it is, the caller's mistake: a 400 with a fixed message that names the route and not the
// body, and no stack. What this test protects did not change: the answer, the log and an intermediary that records the answer must
// not repeat the body.
it("answers a typed body that is not JSON with a 400 that names the route and does not repeat the body", async () => {
  const handler = createRoute()
    .POST({ auth: false, allowDuringMaintenance: true, body: z.object({ a: z.string() }) })
    .handler(async () => ({ ok: true }))
    .toNextApiHandler();
  const res = response();
  await handler(
    {
      url: "/api/probe",
      method: "POST",
      headers: {},
      cookies: {},
      query: {},
      body: `${BODY_SECRET} is { not json`,
    } as any,
    res
  );
  expect(res.statusCode).toBe(400);
  expect(res.body.message).toBe("Body POST /api/probe is not valid JSON");
  expect(Object.keys(res.body)).not.toContain("details");
  expect(Object.keys(res.body)).not.toContain("stackArray");
  expect(JSON.stringify(res.body)).not.toContain(BODY_SECRET.slice(0, 6));
});
