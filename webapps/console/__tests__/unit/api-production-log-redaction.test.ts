import { afterEach, beforeEach, expect, it, vi } from "vitest";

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
import { ApiError } from "../../lib/shared/errors";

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

// JITSU-321: in production an unexpected failure answers a reference, and everything about it goes to the log under that
// reference. "Everything" is not the raw response object: the same object may carry the request body, the object that was being
// validated, and a validation issue whose message repeats the value it refused (an enum's does), and the log is read by more
// people and kept longer than the answer. The log line goes through the same redaction as the other error lines of the handler.
const SECRET_VALUE = "secret-enum-value-7731";
const SECRET_BODY = "secret-body-4410";
const SECRET_OBJECT = "secret-object-9052";

it("logs the reference, the code and the path of a failure, and none of the values its response object carries", async () => {
  const handler = createRoute()
    .GET({ auth: false })
    .handler(async () => {
      throw new ApiError("Response for GET /api/probe doesn't match required schema", {
        responseObject: {
          zodError: {
            issues: [
              {
                code: "invalid_enum_value",
                path: ["level"],
                message: `Invalid enum value. Expected 'debug' | 'info', received '${SECRET_VALUE}'`,
              },
            ],
          },
          body: SECRET_BODY,
          object: { password: SECRET_OBJECT },
        },
      });
    })
    .toNextApiHandler();
  const res = response();
  await handler({ url: "/api/probe?x=1", method: "GET", headers: {}, cookies: {}, query: {} } as any, res);

  expect(res.statusCode).toBe(500);
  expect(res.body.message).toMatch(/^Internal server error\. Reference: /);
  const reference = String(res.body.requestId);

  const line = logged.lines.find(l => l.includes(`reference=${reference}`));
  expect(line, JSON.stringify(logged.lines)).toBeDefined();
  expect(line).toContain("invalid_enum_value");
  expect(line).toContain('"path":["level"]');
  expect(line).toContain("[not logged]");
  for (const secret of [SECRET_VALUE, SECRET_BODY, SECRET_OBJECT]) {
    expect(logged.lines.join("\n")).not.toContain(secret);
    expect(JSON.stringify(res.body)).not.toContain(secret);
  }
});

it("still logs a failure that is not an ApiError, with its reference", async () => {
  const handler = createRoute()
    .GET({ auth: false })
    .handler(async () => {
      throw new Error("boom");
    })
    .toNextApiHandler();
  const res = response();
  await handler({ url: "/api/probe", method: "GET", headers: {}, cookies: {}, query: {} } as any, res);
  const reference = String(res.body.requestId);
  expect(logged.lines.some(l => l.includes(`reference=${reference}`))).toBe(true);
});
