import { afterEach, beforeEach, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  withCause: vi.fn(),
  log: vi.fn(),
  findFirst: vi.fn(),
}));

// The logger prints an Error passed as a plain argument as `{}`; only `withCause` keeps its message and stack. The
// response to the caller no longer carries the message, so the log is the only place left to find out what failed.
vi.mock("juava", async () => {
  const actual = await vi.importActual<object>("juava");
  const atError = () => ({
    withCause: (e: unknown) => {
      spies.withCause(e);
      return { log: spies.log };
    },
    log: spies.log,
  });
  return { ...actual, getLog: () => ({ atError, atWarn: atError, atInfo: atError, atDebug: atError }) };
});
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ connectorPackage: { findFirst: spies.findFirst } }) },
}));

beforeEach(() => {
  spies.withCause.mockReset();
  spies.log.mockReset();
  spies.findFirst.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

it("logs the exception behind the reference, and answers the caller without it", async () => {
  const failure = new Error("connect ECONNREFUSED 10.0.0.5:5432");
  spies.findFirst.mockRejectedValue(failure);
  const { default: handler } = await import("../../pages/api/sources/logo");
  const sent: { status: number; body: any } = { status: 0, body: undefined };
  const res: any = {
    setHeader: () => res,
    status(c: number) {
      sent.status = c;
      return res;
    },
    json(b: any) {
      sent.body = b;
      return res;
    },
    send(b: any) {
      sent.body = b;
      return res;
    },
  };
  vi.stubEnv("NODE_ENV", "production");
  await handler({ query: { type: "airbyte", package: "someone/source-x" } }, res);

  expect(sent.status).toBe(500);
  expect(sent.body).toMatchObject({ error: "internal_error" });
  expect(JSON.stringify(sent.body)).not.toContain("ECONNREFUSED");
  // the exception is attached as the cause, and the line carries the reference the caller was given
  expect(spies.withCause).toHaveBeenCalledWith(failure);
  expect(spies.log.mock.calls[0][0]).toContain(`reference=${sent.body.requestId}`);
});
