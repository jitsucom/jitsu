import { describe, expect, it } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import backfillRoute from "../../pages/api/admin/domain-claims-backfill";

// JITSU-304 phase 1 through the real route handler with real API keys: only a platform admin can run it, and it changes nothing
// unless asked to.

const name = (label = "t") => `${label}-${randomId(8).toLowerCase()}.example.com`;

async function keyString(userId: string) {
  const secret = randomId(24);
  const token = await deps().prisma.userApiToken.create({ data: { hint: "x***", hash: createHash(secret), userId } });
  return `${token.id}:${secret}`;
}

async function post(key: string, body?: unknown) {
  const out = { status: 200, body: undefined as any };
  const res: any = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(b: any) {
      out.body = b;
      return this;
    },
    send(b: any) {
      out.body = b;
      return this;
    },
    setHeader() {},
    getHeader() {},
    end() {},
  };
  await backfillRoute(
    {
      method: "POST",
      headers: { host: "localhost", authorization: `Bearer ${key}` },
      query: {},
      body,
      cookies: {},
      url: "/",
    } as any,
    res
  );
  return out;
}

async function streamWith(domain: string) {
  const w = await seedWorkspace();
  await deps().prisma.configurationObject.create({
    data: { workspaceId: w.workspace.id, type: "stream", config: { name: "site", domains: [domain] }, deleted: false },
  });
  return w;
}
const claims = (domain: string) => deps().prisma.domainClaim.findMany({ where: { domain } });

describe("POST /api/admin/domain-claims-backfill", () => {
  it("is a dry run when no body is sent: the report lists the name and nothing is written", async () => {
    const admin = await seedWorkspace({ admin: true });
    const n = name();
    const w = await streamWith(n);
    const r = await post(await keyString(admin.user.internalId!));
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(true);
    expect(r.body.grandfathered).toContainEqual({ domain: n, workspaceId: w.workspace.id, was: "none" });
    expect(await claims(n)).toEqual([]);
  });

  it("writes the grandfathered row only with dryRun false", async () => {
    const admin = await seedWorkspace({ admin: true });
    const n = name();
    const w = await streamWith(n);
    const r = await post(await keyString(admin.user.internalId!), { dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(false);
    expect((await claims(n)).map(c => [c.workspaceId, c.status])).toEqual([[w.workspace.id, "grandfathered"]]);
  });

  it("refuses a workspace owner who is not a platform admin, and writes nothing", async () => {
    const n = name();
    const w = await streamWith(n);
    const r = await post(await keyString(w.user.internalId!), { dryRun: false });
    expect(r.status).toBe(403);
    expect(await claims(n)).toEqual([]);
  });

  it("refuses a body that is not a boolean for dryRun instead of guessing", async () => {
    const admin = await seedWorkspace({ admin: true });
    const n = name();
    await streamWith(n);
    const r = await post(await keyString(admin.user.internalId!), { dryRun: "false" });
    // the framework answers a body that does not parse with an error status (500 today for every route); what matters is that it
    // is refused and not read as "false"
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await claims(n)).toEqual([]);
  });
});
