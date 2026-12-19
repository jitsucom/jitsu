import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import domainCheckRoute from "../../pages/api/[workspaceId]/domain-check";

// JITSU-304 phase 2: under DOMAIN_VERIFICATION=enforce a name that is not verified (or grandfathered) for the workspace never reaches the ingress
// manager: no certificate is requested for it, and no DNS authorization for a wildcard. The ingress manager is replaced by a spy.
const ingress = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  customDomainCnames: ["cname.jitsu.test"],
  checkOrAddToIngress: async (domain: string) => {
    ingress.calls.push(domain);
    return { status: "ok" };
  },
}));

beforeEach(() => {
  ingress.calls.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "ingress-key");
};

async function keyFor(userId: string) {
  const secret = randomId(24);
  const token = await prisma().userApiToken.create({ data: { hint: "x***", hash: createHash(secret), userId } });
  return `${token.id}:${secret}`;
}
async function call(key: string, query: Record<string, string>) {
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
  await domainCheckRoute(
    {
      method: "GET",
      headers: { host: "localhost", authorization: `Bearer ${key}` },
      query,
      cookies: {},
      url: "/",
    } as any,
    res
  );
  return out;
}
const claim = (workspaceId: string, domain: string, status: string) =>
  prisma().domainClaim.create({
    data: { workspaceId, domain, status, verifiedAt: status === "pending" ? null : new Date() },
  });

/** A workspace that already has the name attached (so the plan gate for NEW names does not apply), and a key for it. */
async function workspaceWith(domain: string) {
  const w = await seedWorkspace();
  await svc().create(w.user, w.workspace.id, "domain", { name: domain }, { generateId: true });
  return { ...w, key: await keyFor(w.user.internalId) };
}

describe("GET domain-check under enforce", () => {
  it("answers requires_verification for a pending claim and does not call the ingress manager", async () => {
    enforce();
    const n = `p-${id()}.example.com`;
    const w = await workspaceWith(n);
    await claim(w.workspace.id, n, "pending").catch(() => undefined); // the write recorded it already in enforce mode
    const r = await call(w.key, { workspaceId: w.workspace.id, domain: n });
    expect(r.body).toMatchObject({
      ok: false,
      reason: "requires_verification",
      verification: { status: "pending", enforced: true },
    });
    expect(ingress.calls).toEqual([]);
  });

  it("calls the ingress manager for a verified or a grandfathered name", async () => {
    enforce();
    for (const status of ["verified", "grandfathered"]) {
      const n = `${status}-${id()}.example.com`;
      const w = await workspaceWith(n);
      await prisma().domainClaim.upsert({
        where: { workspaceId_domain: { workspaceId: w.workspace.id, domain: n } },
        create: { workspaceId: w.workspace.id, domain: n, status, verifiedAt: new Date() },
        update: { status, verifiedAt: new Date() },
      });
      const r = await call(w.key, { workspaceId: w.workspace.id, domain: n });
      expect(r.body).toMatchObject({ ok: true });
      expect(ingress.calls).toContain(n);
    }
  });

  it("does not call the ingress manager for a wildcard name (it creates a DNS authorization before it looks at DNS)", async () => {
    enforce();
    const zone = `wild-${id()}.example.com`;
    const w = await workspaceWith(`x.${zone}`);
    const r = await call(w.key, { workspaceId: w.workspace.id, domain: `*.${zone}` });
    expect(r.body).toMatchObject({ ok: false, reason: "requires_verification" });
    // what the editor needs to tell a wildcard (which no proof can serve) from a name that only waits for its proof
    expect(r.body.verification).toMatchObject({ status: "unsupported", enforced: true });
    expect(ingress.calls).toEqual([]);
  });

  // domain-check used to replace the name by a saved wildcard of the workspace before the ingress call. A verified subdomain must be provisioned as
  // itself: a wildcard would create a DNS authorization, which enforce keeps away from the ingress manager.
  it("provisions a verified name as itself even when the workspace has a saved wildcard that covers it", async () => {
    enforce();
    const zone = `cover-${id()}.example.com`;
    const child = `track.${zone}`;
    const w = await workspaceWith(`*.${zone}`);
    await prisma().domainClaim.upsert({
      where: { workspaceId_domain: { workspaceId: w.workspace.id, domain: child } },
      create: { workspaceId: w.workspace.id, domain: child, status: "verified", verifiedAt: new Date() },
      update: { status: "verified", verifiedAt: new Date() },
    });
    const r = await call(w.key, { workspaceId: w.workspace.id, domain: child });
    expect(r.body).toMatchObject({ ok: true });
    expect(ingress.calls).toEqual([child]);
  });

  // The editor offers the takeover dialog only for a claim that can be taken over: a verified one. A grandfathered one has no proof to lapse, and
  // the save always refuses it.
  it("says, for a name held by another workspace, whether that claim can be taken over", async () => {
    enforce();
    for (const [status, transferable] of [
      ["verified", true],
      ["grandfathered", false],
    ] as const) {
      const n = `${status}-held-${id()}.example.com`;
      const holder = await seedWorkspace();
      await claim(holder.workspace.id, n, status);
      const w = await workspaceWith(`mine-${id()}.example.com`);
      const r = await call(w.key, { workspaceId: w.workspace.id, domain: n });
      expect(r.body).toMatchObject({ ok: false, reason: "used_by_other_workspace", transferable });
      expect(ingress.calls).toEqual([]);
    }
  });

  it("does not say it while the mode is observe", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "ingress-key");
    const n = `observe-held-${id()}.example.com`;
    const holder = await seedWorkspace();
    await prisma().configurationObject.create({
      data: { workspaceId: holder.workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    const w = await workspaceWith(`mine-${id()}.example.com`);
    const r = await call(w.key, { workspaceId: w.workspace.id, domain: n });
    expect(r.body).toMatchObject({ ok: false, reason: "used_by_other_workspace" });
    expect(r.body).not.toHaveProperty("transferable");
  });

  it("is unchanged while the mode is observe: the ingress manager is called for a pending name", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "ingress-key");
    const n = `o-${id()}.example.com`;
    const w = await workspaceWith(n);
    const r = await call(w.key, { workspaceId: w.workspace.id, domain: n });
    expect(r.body).toMatchObject({ ok: true });
    expect(r.body.verification).not.toHaveProperty("enforced"); // the answer of observe does not change
    expect(ingress.calls).toContain(n);
  });
});

describe("saving a stream under enforce", () => {
  const saveStream = (w: Awaited<ReturnType<typeof seedWorkspace>>, domains: string[]) =>
    svc().create(w.user, w.workspace.id, "stream", { name: "site", domains }, { generateId: true });

  it("does not provision a new name, which has no proof yet, and provisions one that is verified", async () => {
    enforce();
    const [fresh, proven] = [`fresh-${id()}.example.com`, `proven-${id()}.example.com`];
    const w = await seedWorkspace();
    await claim(w.workspace.id, proven, "verified");
    await saveStream(w, [fresh, proven]);
    expect(ingress.calls).toContain(proven);
    expect(ingress.calls).not.toContain(fresh);
  });

  it("provisions every name as before while the mode is off", async () => {
    const n = `off-${id()}.example.com`;
    const w = await seedWorkspace();
    await saveStream(w, [n]);
    expect(ingress.calls).toContain(n);
  });
});

// A stream saved through the REST API or the CLI provisions its names itself (nobody calls domain-check). A saved wildcard of the workspace used to end
// that for every name under it, before the claim was looked at; under enforce the wildcard is not provisioned, so a verified subdomain was left with
// no ingress entry and no certificate (review of 15 Dec 2026).
describe("saving a stream under a saved wildcard (enforce)", () => {
  const saveUnder = async (w: Awaited<ReturnType<typeof workspaceWith>>, names: string[]) =>
    svc().create(w.user, w.workspace.id, "stream", { name: `site-${id()}`, domains: names }, { generateId: true });

  it("provisions a verified name that a saved wildcard of the workspace covers", async () => {
    enforce();
    const zone = `wc-${id()}.example.com`;
    const child = `track.${zone}`;
    const w = await workspaceWith(`*.${zone}`);
    await claim(w.workspace.id, child, "verified");
    await saveUnder(w, [child]);
    expect(ingress.calls).toEqual([child]);
  });

  it("does not provision a pending name under the wildcard (control)", async () => {
    enforce();
    const zone = `wcp-${id()}.example.com`;
    const w = await workspaceWith(`*.${zone}`);
    await saveUnder(w, [`track.${zone}`]);
    expect(ingress.calls).toEqual([]);
  });

  it("keeps the shortcut outside enforce: a name under a saved wildcard is not provisioned one by one", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "ingress-key");
    const zone = `wco-${id()}.example.com`;
    const w = await workspaceWith(`*.${zone}`);
    await saveUnder(w, [`track.${zone}`]);
    expect(ingress.calls).toEqual([]);
  });
});
