import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../../lib/server/log", () => {
  const chain: any = {
    withCause: () => chain,
    log: (message: string) => {
      logged.lines.push(String(message));
    },
  };
  const logger = { atDebug: () => chain, atInfo: () => chain, atWarn: () => chain, atError: () => chain };
  return { getServerLog: () => logger };
});
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));
vi.mock("next-auth", () => ({ getServerSession: async () => null }));
import { createRoute } from "../../lib/api";

beforeEach(() => {
  logged.lines.length = 0;
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(() => vi.unstubAllEnvs());

function response() {
  const res: any = { statusCode: 200, headers: {} as Record<string, string> };
  res.status = (code: number) => ((res.statusCode = code), res);
  res.setHeader = (name: string, value: string) => ((res.headers[name] = value), res);
  res.json = (body: unknown) => ((res.body = body), res);
  res.send = (body: unknown) => ((res.body = body), res);
  res.end = () => res;
  return res;
}

// JITSU-321: in production an unexpected failure is written to the log under its reference, with the path of each validation
// issue. A path can hold a name the caller or a warehouse chose (the table names of the SQL schema), and `JSON.stringify` writes
// a line break and an escape out, but leaves the C1 controls and the Unicode line and paragraph separators as they are. The other
// log lines of the handler write those out; this one has to as well, because a text log reader breaks a line at them.
it.each([
  ["a C1 control (NEL)", String.fromCharCode(0x85)],
  ["the Unicode line separator", String.fromCharCode(0x2028)],
  ["the Unicode paragraph separator", String.fromCharCode(0x2029)],
  ["a line break", String.fromCharCode(0x0a)],
  ["an escape", String.fromCharCode(0x1b)],
])("writes %s of a table name out in the log line of a production failure", async (_label, control) => {
  const table = `t${control}x`;
  const handler = createRoute()
    .GET({ auth: false, result: z.record(z.array(z.object({ name: z.string(), type: z.string() }))) })
    .handler(async () => ({ [table]: [{ name: "c", type: null as any }] }))
    .toNextApiHandler();
  const res = response();
  await handler({ url: "/api/ws/sql/schema", method: "GET", headers: {}, cookies: {}, query: {} } as any, res);

  expect(res.statusCode).toBe(500);
  const line = logged.lines.find(l => l.startsWith("Request for GET /api/ws/sql/schema failed"));
  expect(line).toBeDefined();
  expect(line).not.toContain(control);
  // `JSON.stringify` writes a line break as \n on its own; every other control is written out as \uXXXX
  const written = control === "\n" ? "\\n" : `\\u${control.charCodeAt(0).toString(16).padStart(4, "0")}`;
  expect(line).toContain(`t${written}x`);
  expect(line).toContain("reference=");
});
