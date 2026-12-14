import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// A request that fails validation must leave no trace of its body in the log or in the response. This runs a real route through
// the real handler wrapper; only the logger (replaced by a recorder), the rate limiter and the session lookup are stubbed.
const SECRET = "SECRET-VALUE-314-abcdef";
// The JSON parser quotes only the first characters of a body it cannot read, so this one is short enough to fit in the quote.
const SHORT = "s3cr3t314";

const logged = vi.hoisted(() => ({ lines: [] as { level: string; text: string }[] }));
vi.mock("../../lib/server/log", () => {
  const entry = (level: string) => {
    const e: any = {
      withCause: (cause: any) => {
        logged.lines.push({ level: `${level}:cause`, text: String(cause?.stack ?? cause?.message ?? cause) });
        return e;
      },
      log: (...args: unknown[]) => {
        logged.lines.push({ level, text: args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") });
      },
    };
    return e;
  };
  const logger = {
    atDebug: () => entry("debug"),
    atInfo: () => entry("info"),
    atWarn: () => entry("warn"),
    atError: () => entry("error"),
  };
  return { getServerLog: () => logger };
});
vi.mock("../../lib/server/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/rate-limit")>()),
  getRateLimitOpts: () => undefined,
}));

import { createRoute } from "../../lib/api";

// The routes below are synthetic: they opt out of the maintenance and read-only gate (allowDuringMaintenance), so that the tests reach body parsing
// whatever the environment of the run is, as the API logging tests do. Without it a run with JITSU_CONSOLE_READ_ONLY set gets 503 before any body is read.
const typed = createRoute()
  .POST({
    auth: false,
    allowDuringMaintenance: true,
    body: z.object({ currentPassword: z.string().optional(), newPassword: z.string() }),
  })
  .handler(async () => ({ ok: true }))
  .toNextApiHandler();

const untyped = createRoute()
  .POST({ auth: false, allowDuringMaintenance: true })
  .handler(async ({ body }) => ({ ok: true, body }))
  .toNextApiHandler();

const withEnum = createRoute()
  .POST({ auth: false, allowDuringMaintenance: true, body: z.object({ mode: z.enum(["read", "write"]) }) })
  .handler(async () => ({ ok: true }))
  .toNextApiHandler();

const withStreams = createRoute()
  .POST({
    auth: false,
    allowDuringMaintenance: true,
    body: z.object({ streams: z.record(z.object({ mode: z.enum(["read", "write"]) })) }),
  })
  .handler(async () => ({ ok: true }))
  .toNextApiHandler();

async function call(handler: any, body: unknown) {
  const res: any = { statusCode: 200, headers: {} as Record<string, string>, payload: undefined as unknown };
  res.setHeader = (k: string, v: string) => {
    res.headers[k] = v;
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (p: unknown) => {
    res.payload = p;
    return res;
  };
  res.send = res.json;
  res.end = () => res;
  const req: any = {
    method: "POST",
    url: "/api/test",
    headers: {},
    query: {},
    cookies: {},
    body,
    socket: { remoteAddress: "127.0.0.1" },
  };
  await handler(req, res);
  return { status: res.statusCode as number, response: JSON.stringify(res.payload ?? null) };
}

const everything = (r: { response: string }) =>
  [r.response, ...logged.lines.map(l => `${l.level} ${l.text}`)].join("\n");

beforeEach(() => {
  logged.lines.length = 0;
});

describe("a request that fails validation does not leave its body in the log or the response", () => {
  it("a body that fails its schema (a secret field sent without the required one)", async () => {
    const r = await call(typed, { currentPassword: SECRET });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.response).toContain("newPassword"); // the caller still learns which field is wrong
    expect(everything(r)).not.toContain(SECRET);
  });

  it("a string body that is not JSON, on a route with no body schema", async () => {
    const r = await call(untyped, `${SECRET} is not json`);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(everything(r)).not.toContain(SECRET);
  });

  it("a string body that is not JSON, on a route with a body schema: the parser's quote of the body is not kept either", async () => {
    const r = await call(typed, SHORT);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(everything(r)).not.toContain(SHORT);
  });

  it("the same for a route with no body schema", async () => {
    const r = await call(untyped, SHORT);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(everything(r)).not.toContain(SHORT);
  });

  it("a value that fails an enum: the issue message does not repeat the value", async () => {
    const r = await call(withEnum, { mode: SECRET });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.response).toContain("mode");
    expect(everything(r)).not.toContain(SECRET);
  });

  it("the failure is still logged, at the same level, and tells where it failed", async () => {
    await call(typed, { currentPassword: SECRET });
    const errors = logged.lines.filter(l => l.level.startsWith("error"));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.map(l => l.text).join("\n")).toContain("/api/test");
    expect(errors.map(l => l.text).join("\n")).toContain("newPassword");
  });

  // The response names the exact key. The log is text for people and terminals: JSON.stringify leaves DEL, the C1 controls and
  // the Unicode line separators as they are, so the log line must write them out.
  it("a hostile key stays exact in the response and is written out in the log", async () => {
    for (const key of ["a\u0085b", "c\u007fd", "e\u2028f", "g\u001b[31mh"]) {
      logged.lines.length = 0;
      const r = await call(withStreams, { streams: { [key]: { mode: "nope" } } });
      expect(r.status).toBe(400);
      expect(JSON.parse(r.response).zodError.issues[0].path).toEqual(["streams", key, "mode"]);
      const text = logged.lines.map(l => l.text).join("\n");
      expect(text, JSON.stringify(key)).toContain("mode");
      expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(text), JSON.stringify(key)).toBe(false);
    }
  });

  it("a valid body still works", async () => {
    const r = await call(typed, { currentPassword: "x", newPassword: "y" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.response)).toEqual({ ok: true });
  });
});
