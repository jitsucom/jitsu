import { beforeEach, expect, it, vi } from "vitest";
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
import { validationApiError } from "../../lib/server/validation-error";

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

// JITSU-321: a 400 for a free-form record names the unknown keys, and a key is the caller's own text. The answer is JSON, where
// a line break is written out, but the log line is plain text: a key with a line break would add a line to the log, and one with
// an escape sequence would reach the terminal of whoever reads it.
const KEY = "evil\nFORGED LOG LINE \u001b[31m";

it("writes the control characters of a refused field name out in the log line, and keeps the name in the answer", async () => {
  const handler = createRoute()
    .POST({ auth: false, allowDuringMaintenance: true })
    .handler(async () => {
      const parsed = z
        .object({ a: z.string() })
        .strict()
        .safeParse({ a: "x", [KEY]: 1 });
      throw validationApiError("stream settings", (parsed as any).error);
    })
    .toNextApiHandler();
  const res = response();
  await handler({ url: "/api/probe", method: "POST", headers: {}, cookies: {}, query: {} } as any, res);

  expect(res.statusCode).toBe(400);
  expect(res.body.message).toContain("unknown field(s)");
  const line = logged.lines.find(l => l.includes("/api/probe"));
  expect(line, JSON.stringify(logged.lines)).toBeDefined();
  expect(line).toContain("unknown field(s)");
  expect(line).toContain("\\u000aFORGED LOG LINE \\u001b[31m");
  expect(line).not.toMatch(/[\n\u001b]/);
});
