import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import claimsRoute from "../../pages/api/admin/domain-claims";
import reportRoute from "../../pages/api/admin/domains-report";
import { getExport } from "../../pages/api/admin/export/[name]";
import { changeClaim } from "../../lib/server/domain-claim-admin";
import { waitUntilBlocked } from "./support/lock-wait";

// JITSU-304 phase 2: the support path. A platform admin can grant a workspace a name without a DNS proof (recorded as grandfathered: served, not
// re-checked, not taken over) or remove a claim, and each action leaves an audit entry. Real handlers, real API keys, real database.
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  isDomainCnameValid: async () => true,
}));
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;

async function keyFor(userId: string) {
  const secret = randomId(24);
  const token = await prisma().userApiToken.create({ data: { hint: "x***", hash: createHash(secret), userId } });
  return `${token.id}:${secret}`;
}
function fakeRes() {
  const out = { status: 200, body: undefined as any, text: "" };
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
    writeHead(code: number) {
      out.status = code;
    },
    write(chunk: string) {
      out.text += chunk;
    },
    setHeader() {},
    getHeader() {},
    end() {},
  };
  return { out, res };
}
async function post(key: string, body: unknown) {
  const { out, res } = fakeRes();
  await claimsRoute(
    {
      method: "POST",
      headers: { host: "localhost", authorization: `Bearer ${key}` },
      query: {},
      body,
      cookies: {},
      url: "/",
      socket: { remoteAddress: "127.0.0.1" },
    } as any,
    res
  );
  return out;
}
const admin = async () => {
  const w = await seedWorkspace({ admin: true });
  return { ...w, key: await keyFor(w.user.internalId) };
};
const rowOf = (workspaceId: string, domain: string) =>
  prisma().domainClaim.findUnique({ where: { workspaceId_domain: { workspaceId, domain } } });
const auditOf = (workspaceId: string, domain: string) =>
  prisma().auditLog.findMany({
    where: { type: "domain-claim-admin", workspaceId, objectId: domain },
    orderBy: { timestamp: "asc" },
  });

describe("POST /api/admin/domain-claims", () => {
  it("is for platform admins only", async () => {
    const [member, target] = [await seedWorkspace(), await seedWorkspace()];
    const n = `noadmin-${id()}.example.com`;
    const r = await post(await keyFor(member.user.internalId), {
      action: "grant",
      workspaceId: target.workspace.id,
      domain: n,
      reason: "support",
    });
    expect(r.status).toBe(403);
    expect(await rowOf(target.workspace.id, n)).toBeNull();
  });

  it("grants a name without a proof: recorded as grandfathered, served, and audited with who, what, before and after", async () => {
    const [a, target] = [await admin(), await seedWorkspace()];
    const n = `grant-${id()}.example.com`;
    await prisma().domainClaim.create({ data: { workspaceId: target.workspace.id, domain: n } }); // pending
    const r = await post(a.key, {
      action: "grant",
      workspaceId: target.workspace.id,
      domain: n.toUpperCase(),
      reason: "lost DNS access, ticket 1",
    });
    expect(r).toMatchObject({
      status: 200,
      body: { action: "grant", domain: n, workspaceId: target.workspace.id, before: "pending", after: "grandfathered" },
    });
    expect(await rowOf(target.workspace.id, n)).toMatchObject({
      status: "grandfathered",
      verifiedVia: null,
      verifiedValue: null,
    });
    const audit = await auditOf(target.workspace.id, n);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ severity: "security", userId: a.user.internalId });
    expect(audit[0].changes).toMatchObject({
      action: "grant",
      before: "pending",
      after: "grandfathered",
      reason: "lost DNS access, ticket 1",
    });
  });

  it("refuses to grant a name that another live workspace holds (409), and says who; a deleted holder does not count", async () => {
    const [a, holder, target] = [await admin(), await seedWorkspace(), await seedWorkspace()];
    const n = `held-${id()}.example.com`;
    await prisma().domainClaim.create({
      data: { workspaceId: holder.workspace.id, domain: n, status: "verified", verifiedAt: new Date() },
    });
    const refused = await post(a.key, {
      action: "grant",
      workspaceId: target.workspace.id,
      domain: n,
      reason: "support",
    });
    expect(refused.status).toBe(409);
    expect(await rowOf(target.workspace.id, n)).toBeNull();
    expect(await auditOf(target.workspace.id, n)).toHaveLength(0);
    await prisma().workspace.update({ where: { id: holder.workspace.id }, data: { deleted: true } });
    expect(
      (await post(a.key, { action: "grant", workspaceId: target.workspace.id, domain: n, reason: "support" })).status
    ).toBe(200);
    expect(await rowOf(target.workspace.id, n)).toMatchObject({ status: "grandfathered" });
  });

  // Deleting a row can only leave the newest update time of the claims unchanged or move it back, so ingest would keep its cached export (304) and keep
  // routing the name to the revoked workspace. A served claim is therefore demoted to pending, which is an update.
  it("removes a served claim by demoting it to pending, which moves the export, and audits it; a retry leaves it as it is, and nothing is answered as none", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "admin-key");
    const [a, target] = [await admin(), await seedWorkspace()];
    const n = `remove-${id()}.example.com`;
    await prisma().configurationObject.create({
      data: { workspaceId: target.workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    await prisma().domainClaim.create({
      data: {
        workspaceId: target.workspace.id,
        domain: n,
        status: "verified",
        verifiedAt: new Date(),
        verifiedVia: n,
        verifiedValue: "v",
      },
    });
    const exp = getExport("streams-with-destinations");
    const before = (await exp.lastModified())!;
    await new Promise(r => setTimeout(r, 30));
    const r = await post(a.key, {
      action: "remove",
      workspaceId: target.workspace.id,
      domain: n,
      reason: "customer left",
    });
    expect(r).toMatchObject({ status: 200, body: { action: "remove", before: "verified", after: "pending" } });
    expect(await rowOf(target.workspace.id, n)).toMatchObject({
      status: "pending",
      verifiedVia: null,
      verifiedValue: null,
      verifiedAt: null,
    });
    expect((await exp.lastModified())!.getTime()).toBeGreaterThan(before.getTime());

    // a retry before ingest has polled must NOT delete the pending row: if it carried the newest update time, the export's last-modified would go
    // backward and ingest would get a 304 against its old cache, still routing the name to the revoked workspace
    const afterFirst = (await exp.lastModified())!;
    const again = await post(a.key, {
      action: "remove",
      workspaceId: target.workspace.id,
      domain: n,
      reason: "customer left",
    });
    expect(again).toMatchObject({ status: 200, body: { before: "pending", after: "pending" } });
    expect(await rowOf(target.workspace.id, n)).toMatchObject({ status: "pending" });
    expect((await exp.lastModified())!.getTime()).toBeGreaterThanOrEqual(afterFirst.getTime());

    const none = `none-${id()}.example.com`;
    const nothing = await post(a.key, {
      action: "remove",
      workspaceId: target.workspace.id,
      domain: none,
      reason: "customer left",
    });
    expect(nothing).toMatchObject({ status: 200, body: { before: "none", after: "none" } });
    expect((await auditOf(target.workspace.id, n)).map(e => (e.changes as any).before)).toEqual([
      "verified",
      "pending",
    ]);
  });

  it("refuses a missing reason, an unknown action, a wildcard, a single label and a workspace that does not exist or is deleted", async () => {
    const [a, target, gone] = [await admin(), await seedWorkspace(), await seedWorkspace()];
    await prisma().workspace.update({ where: { id: gone.workspace.id }, data: { deleted: true } });
    const n = `bad-${id()}.example.com`;
    const ok = { action: "grant", workspaceId: target.workspace.id, domain: n, reason: "support" };
    // a body that fails its schema is refused by the handler wrapper: 400 once PR 1684 is in, 500 before it, so only "an error status" is asserted
    expect((await post(a.key, { ...ok, reason: "" })).status).toBeGreaterThanOrEqual(400);
    expect((await post(a.key, { ...ok, action: "delete" })).status).toBeGreaterThanOrEqual(400);
    expect((await post(a.key, { ...ok, domain: `*.${n}` })).status).toBe(400);
    expect((await post(a.key, { ...ok, domain: "localhost" })).status).toBe(400);
    expect((await post(a.key, { ...ok, workspaceId: "no-such-workspace" })).status).toBe(404);
    expect((await post(a.key, { ...ok, workspaceId: gone.workspace.id })).status).toBe(404);
    expect(await rowOf(target.workspace.id, n)).toBeNull();
  });
});

describe("GET /api/admin/domains-report", () => {
  async function report(key: string) {
    const { out, res } = fakeRes();
    await reportRoute(
      {
        method: "GET",
        headers: { host: "localhost", authorization: `Bearer ${key}` },
        query: {},
        cookies: {},
        url: "/",
      } as any,
      res
    );
    return JSON.parse(out.text.replace(/\n/g, "")) as any[];
  }

  it("adds the ownership state and where it was proven to each domain, while the mode is not off", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "report-key");
    const [a, w] = [await admin(), await seedWorkspace()];
    const [proven, pending, bare] = [
      `rep-v-${id()}.example.com`,
      `rep-p-${id()}.example.com`,
      `rep-n-${id()}.example.com`,
    ];
    await prisma().configurationObject.create({
      data: { workspaceId: w.workspace.id, type: "stream", config: { name: "site", domains: [proven, pending, bare] } },
    });
    await prisma().domainClaim.create({
      data: {
        workspaceId: w.workspace.id,
        domain: proven,
        status: "verified",
        verifiedAt: new Date(),
        verifiedVia: proven,
        verifiedValue: "v",
      },
    });
    await prisma().domainClaim.create({ data: { workspaceId: w.workspace.id, domain: pending } });
    const rows = (await report(a.key)).filter(r => r.workspaceId === w.workspace.id);
    const by = (d: string) => rows.find(r => r.domain === d);
    expect(by(proven)).toMatchObject({ ownership: "verified", verifiedVia: proven, configured: true });
    expect(by(pending)).toMatchObject({ ownership: "pending" });
    expect(by(bare)).toMatchObject({ ownership: "none" });
  });

  it("is exactly as before while the mode is off: no ownership columns and no claim table read", async () => {
    const [a, w] = [await admin(), await seedWorkspace()];
    const d = `rep-off-${id()}.example.com`;
    await prisma().configurationObject.create({
      data: { workspaceId: w.workspace.id, type: "stream", config: { name: "site", domains: [d] } },
    });
    const spy = vi.spyOn(prisma().domainClaim, "findMany");
    const row = (await report(a.key)).find(r => r.domain === d && r.workspaceId === w.workspace.id)!;
    expect(row).toBeTruthy();
    expect(Object.keys(row)).not.toContain("ownership");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// The admin path takes the name as the verification and configuration APIs do, and reports the transition that it really made (review of 15 Dec 2026).
describe("changeClaim", () => {
  it("refuses to grant a name that is not a valid hostname, and writes nothing for it", async () => {
    const { workspace } = await seedWorkspace();
    for (const bad of [
      `bad label-${id()}.example.com`,
      `-lead-${id()}.example.com`,
      `dots..${id()}.example.com`,
      `under_score-${id()}.example.com`,
    ]) {
      await expect(changeClaim(prisma(), "grant", workspace.id, bad), bad).rejects.toMatchObject({ status: 400 });
    }
    expect(await prisma().domainClaim.count({ where: { workspaceId: workspace.id } })).toBe(0);
  });

  it("still removes a claim that is stored under a name the grant would refuse (control)", async () => {
    const { workspace } = await seedWorkspace();
    const odd = `odd label-${id()}.example.com`;
    await prisma().domainClaim.create({
      data: { workspaceId: workspace.id, domain: odd, status: "verified", verifiedAt: new Date() },
    });
    await expect(changeClaim(prisma(), "remove", workspace.id, odd)).resolves.toMatchObject({
      before: "verified",
      after: "pending",
    });
  });

  // A second connection holds an uncommitted promotion of the claim to verified (what a Verify that commits between the read and the write does).
  async function whileVerifyIsCommitting(workspaceId: string, domain: string, act: () => Promise<any>) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let promoted!: () => void;
    const promotedInTransaction = new Promise<void>(resolve => (promoted = resolve));
    const verify = prisma().$transaction(
      async tx => {
        await tx.domainClaim.update({
          where: { workspaceId_domain: { workspaceId, domain } },
          data: { status: "verified", verifiedAt: new Date(), verifiedVia: domain, verifiedValue: "proof" },
        });
        promoted();
        await gate;
      },
      { timeout: 20_000 }
    );
    await promotedInTransaction;
    const acting = act();
    const blocked = await waitUntilBlocked(prisma(), 3000);
    release();
    await verify;
    return { result: await acting, blocked };
  }

  it("audits a grant as verified to grandfathered when a verification promoted the claim after the admin looked", async () => {
    const { workspace } = await seedWorkspace();
    const n = `grant-${id()}.example.com`;
    await prisma().domainClaim.create({ data: { workspaceId: workspace.id, domain: n, status: "pending" } });
    const { result, blocked } = await whileVerifyIsCommitting(workspace.id, n, () =>
      changeClaim(prisma(), "grant", workspace.id, n)
    );
    expect(blocked, "the grant waited for the verification").toBe(true);
    expect(result).toMatchObject({ before: "verified", after: "grandfathered" });
  });

  // When the claim is absent there is no row to lock: a first verification can commit between the read of the prior state and the write of the grant, and the grant
  // would replace a verified claim while the audit says none (review of 15 Dec 2026).
  it("audits a grant as verified to grandfathered when a first verification created the claim after the admin looked", async () => {
    const { workspace } = await seedWorkspace();
    const n = `first-${id()}.example.com`;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let created!: () => void;
    const createdInTransaction = new Promise<void>(resolve => (created = resolve));
    const verify = prisma().$transaction(
      async tx => {
        await tx.domainClaim.create({
          data: {
            workspaceId: workspace.id,
            domain: n,
            status: "verified",
            verifiedAt: new Date(),
            verifiedVia: n,
            verifiedValue: "proof",
          },
        });
        created();
        await gate;
      },
      { timeout: 20_000 }
    );
    await createdInTransaction;
    const granting = changeClaim(prisma(), "grant", workspace.id, n);
    const blocked = await waitUntilBlocked(prisma(), 3000);
    release();
    await verify;
    expect(blocked, "the grant waited for the first verification").toBe(true);
    await expect(granting).resolves.toMatchObject({ before: "verified", after: "grandfathered" });
    expect(
      (
        await prisma().domainClaim.findUniqueOrThrow({
          where: { workspaceId_domain: { workspaceId: workspace.id, domain: n } },
        })
      ).status
    ).toBe("grandfathered");
  });

  // The insert of the grant is skipped when the one-owner index refuses it. That is not a grant: it has to end as the refusal that it was before (409), and leave no row.
  it("refuses with 409, and writes no row, when another workspace's claim on the name commits while the grant is waiting", async () => {
    await prisma().$executeRawUnsafe(readFileSync(path.join(__dirname, "../../prisma/domain-claim.sql"), "utf8"));
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const n = `race-${id()}.example.com`;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let created!: () => void;
    const createdInTransaction = new Promise<void>(resolve => (created = resolve));
    const other = prisma().$transaction(
      async tx => {
        await tx.domainClaim.create({
          data: {
            workspaceId: b.workspace.id,
            domain: n,
            status: "verified",
            verifiedAt: new Date(),
            verifiedVia: n,
            verifiedValue: "proof",
          },
        });
        created();
        await gate;
      },
      { timeout: 20_000 }
    );
    await createdInTransaction;
    const granting = changeClaim(prisma(), "grant", a.workspace.id, n).then(
      () => "granted",
      (e: any) => e?.status
    );
    const blocked = await waitUntilBlocked(prisma(), 3000);
    release();
    await other;
    expect(blocked, "the grant waited for the other claim").toBe(true);
    expect(await granting).toBe(409);
    expect(await prisma().domainClaim.count({ where: { workspaceId: a.workspace.id, domain: n } })).toBe(0);
  });

  it("audits a grant of a name with no claim as none to grandfathered (control)", async () => {
    const { workspace } = await seedWorkspace();
    const n = `none-${id()}.example.com`;
    await expect(changeClaim(prisma(), "grant", workspace.id, n)).resolves.toMatchObject({
      before: "none",
      after: "grandfathered",
    });
  });

  it("removes a claim that a verification promoted after the admin looked, instead of leaving it served", async () => {
    const { workspace } = await seedWorkspace();
    const n = `remove-${id()}.example.com`;
    await prisma().domainClaim.create({ data: { workspaceId: workspace.id, domain: n, status: "pending" } });
    const { result, blocked } = await whileVerifyIsCommitting(workspace.id, n, () =>
      changeClaim(prisma(), "remove", workspace.id, n)
    );
    expect(blocked, "the removal waited for the verification").toBe(true);
    expect(result).toMatchObject({ before: "verified", after: "pending" });
    expect(
      (
        await prisma().domainClaim.findUniqueOrThrow({
          where: { workspaceId_domain: { workspaceId: workspace.id, domain: n } },
        })
      ).status
    ).toBe("pending");
  });
});
