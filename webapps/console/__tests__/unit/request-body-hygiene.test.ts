import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// JITSU-321: a body that fails validation may be a password or a connector credential. The failure says where and what
// kind, never the value: not in the response, and not in the line the handler logs for it (which prints the error's
// response object). The tests send a body that carries recognisable secrets and look for them in both places.
const lines: string[] = [];

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue(null) }));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" } }));
vi.mock("../../lib/server/firebase-server", () => ({ isFirebaseEnabled: () => false, getFirebaseUser: vi.fn() }));
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));
vi.mock("../../lib/server/log", () => {
  const chain = () => {
    const c: any = { withCause: () => c, log: (m: string) => lines.push(String(m)) };
    return c;
  };
  return { getServerLog: () => ({ atError: chain, atWarn: chain, atInfo: chain, atDebug: chain }) };
});

import { nextJsApiHandler, type Api } from "../../lib/api";

const SECRETS = ["hunter2-SECRET", "n3w-SECRET"];

const withSchema: Api = {
  POST: {
    auth: false,
    types: { body: z.object({ currentPassword: z.string(), newPassword: z.string() }) },
    handle: async () => ({ ok: true }),
  },
};
const withoutSchema: Api = { POST: { auth: false, handle: async () => ({ ok: true }) } };

function run(api: Api, body: unknown) {
  return new Promise<{ status: number; body: any }>(resolve => {
    const out = { status: 200, body: undefined as any };
    const res: any = {
      setHeader: () => res,
      status(c: number) {
        out.status = c;
        return res;
      },
      send(b: any) {
        out.body = b;
        resolve(out);
      },
      json(b: any) {
        out.body = b;
        resolve(out);
      },
    };
    const req: any = { method: "POST", url: "/api/user/change-password", headers: {}, query: {}, cookies: {}, body };
    void nextJsApiHandler(api)(req, res);
  });
}

function expectNoSecrets(response: unknown) {
  const sent = JSON.stringify(response);
  const logged = lines.join("\n");
  for (const secret of SECRETS) {
    expect(sent, `response contains ${secret}`).not.toContain(secret);
    expect(logged, `log contains ${secret}`).not.toContain(secret);
  }
}

beforeEach(() => {
  lines.length = 0;
  vi.stubEnv("NODE_ENV", "production");
});

describe("a body that fails validation", () => {
  // cut off mid-string, as a dropped connection or a client bug would
  const truncated = '{"currentPassword":"hunter2-SECRET","newPassword":"n3w-SECRET';

  it.each([
    ["with a body schema", withSchema],
    ["without a body schema", withoutSchema],
  ] as [string, Api][])("is not echoed or logged when it is not JSON, on a route %s", async (_name, api) => {
    const r = await run(api, truncated);
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ message: "Body POST /api/user/change-password is not valid JSON" });
    expectNoSecrets(r.body);
  });

  it("is not echoed or logged when it is JSON that fails the schema, and the field-level issues remain", async () => {
    const r = await run(withSchema, '{"currentPassword":123,"newPassword":"n3w-SECRET"}');
    expect(r.status).toBe(400);
    expect(r.body.body).toBeUndefined();
    expect(r.body.zodError.issues[0]).toMatchObject({ path: ["currentPassword"] });
    expectNoSecrets(r.body);
  });

  it("is still read when it is valid", async () => {
    const r = await run(withSchema, '{"currentPassword":"a","newPassword":"b"}');
    expect(r).toMatchObject({ status: 200, body: { ok: true } });
  });
});
