import { beforeEach, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../../lib/server/log", () => {
  const chain: any = {
    withCause: () => chain,
    log: (message: string) => logged.lines.push(String(message)),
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
    r => r.POST({ auth: false, body: z.object({ a: z.string() }) }).handler(async () => ({ ok: true })),
    { method: "POST", query: {}, body: { a: 1 } },
  ],
  [
    "a body that is not JSON",
    r => r.POST({ auth: false }).handler(async () => ({ ok: true })),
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
