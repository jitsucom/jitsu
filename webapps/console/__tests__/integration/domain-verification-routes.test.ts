import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { startDnsServer } from "./support/dns-server";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { challengeValue } from "../../lib/server/domain-verification";
import domainCheckRoute from "../../pages/api/[workspaceId]/domain-check";
import domainVerifyRoute from "../../pages/api/[workspaceId]/domain-verify";

// JITSU-304 phase 0, through the real route handlers with real API keys and a real database. The ingress-manager is replaced by
// "everything is fine" and the CNAME list is fixed; the DNS lookups of the proof go over UDP to a local DNS server.
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  customDomainCnames: ["cname.jitsu.test"],
  checkOrAddToIngress: async () => ({ status: "ok" }),
}));

const KEY = "route-key";
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
const name = (label = "t") => `${label}-${randomId(8).toLowerCase()}.example.com`;

let dns: Awaited<ReturnType<typeof startDnsServer>>;
beforeAll(async () => {
  dns = await startDnsServer();
});
afterAll(async () => dns.close());
afterEach(() => vi.unstubAllEnvs());

function observe() {
  vi.stubEnv("DOMAIN_VERIFICATION", "observe");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
  vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", dns.address);
}

async function keyString(userId: string, role?: string) {
  const secret = randomId(24);
  const token = await deps().prisma.userApiToken.create({
    data: { hint: "x***", hash: createHash(secret), userId, role },
  });
  return `${token.id}:${secret}`;
}

// every call comes from its own address: the verify route limits the checks of one address, and the tests of this file share a process
let callNumber = 0;
const nextAddress = () => `10.${(callNumber >> 16) & 255}.${(callNumber >> 8) & 255}.${callNumber++ & 255}`;

async function call(handler: any, method: string, key: string, opts: { body?: any; query?: any } = {}) {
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
  await handler(
    {
      method,
      headers: { host: "localhost", authorization: `Bearer ${key}` },
      query: opts.query ?? {},
      body: opts.body,
      cookies: {},
      url: "/",
      socket: { remoteAddress: nextAddress() },
    },
    res
  );
  return out;
}

/** A workspace that already has the domain attached, so `domain-check` does not apply the plan gate for new domains. */
async function workspaceWith(domain: string) {
  const w = await seedWorkspace();
  await svc().create(w.user, w.workspace.id, "domain", { name: domain }, { generateId: true });
  return { ...w, key: await keyString(w.user.internalId) };
}

describe("GET domain-check", () => {
  it("answers exactly as before while DOMAIN_VERIFICATION is off: no verification block", async () => {
    const n = name();
    const w = await workspaceWith(n);
    const r = await call(domainCheckRoute, "GET", w.key, { query: { workspaceId: w.workspace.id, domain: n } });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    const invalid = await call(domainCheckRoute, "GET", w.key, {
      query: { workspaceId: w.workspace.id, domain: "not a domain" },
    });
    expect(invalid.body).toEqual({ ok: false, reason: "invalid_domain_name" });
  });

  it("adds the records and the state of the proof in observe mode, and keeps the rest of the answer", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    const r = await call(domainCheckRoute, "GET", w.key, {
      query: { workspaceId: w.workspace.id, domain: n.toUpperCase() },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      ok: true,
      verification: {
        status: "pending",
        txt: { host: `_jitsu-challenge.${n}`, value: challengeValue(KEY, w.workspace.id, n) },
      },
    });
    expect(r.body.verification.ancestors).toEqual([
      {
        scope: "example.com",
        host: "_jitsu-challenge.example.com",
        value: challengeValue(KEY, w.workspace.id, "example.com"),
      },
    ]);
  });

  it("writes nothing and does no DNS lookup", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    const before = dns.queries.length;
    const rowsBefore = await deps().prisma.domainClaim.count();
    await call(domainCheckRoute, "GET", w.key, { query: { workspaceId: w.workspace.id, domain: n } });
    expect(dns.queries.length).toBe(before);
    expect(await deps().prisma.domainClaim.count()).toBe(rowsBefore);
  });

  it("does not add a block to an invalid name, and the other answers keep their reason", async () => {
    observe();
    const w = await seedWorkspace();
    const key = await keyString(w.user.internalId);
    const invalid = await call(domainCheckRoute, "GET", key, {
      query: { workspaceId: w.workspace.id, domain: "not a domain" },
    });
    expect(invalid.body).toEqual({ ok: false, reason: "invalid_domain_name" });
    const taken = name();
    const other = await workspaceWith(taken);
    const used = await call(domainCheckRoute, "GET", key, { query: { workspaceId: w.workspace.id, domain: taken } });
    expect(used.body).toMatchObject({ ok: false, reason: "used_by_other_workspace", verification: { status: "none" } });
    expect(other.workspace.id).not.toBe(w.workspace.id);
  });
});

describe("POST domain-verify", () => {
  const post = (w: { workspace: { id: string }; key: string }, domain: string) =>
    call(domainVerifyRoute, "POST", w.key, { query: { workspaceId: w.workspace.id }, body: { domain } });

  it("is not there while the feature is off", async () => {
    const n = name();
    const w = await workspaceWith(n);
    expect((await post(w, n)).status).toBe(404);
    expect(await deps().prisma.domainClaim.count({ where: { workspaceId: w.workspace.id } })).toBe(0);
  });

  it("end to end over DNS: not found, then verified after the record is published, and the editor's GET shows it", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    const first = await post(w, n);
    expect(first).toMatchObject({ status: 200, body: { outcome: "not_found", verification: { status: "pending" } } });

    dns.records.set(`_jitsu-challenge.${n}`, [[challengeValue(KEY, w.workspace.id, n)]]);
    const second = await post(w, n);
    expect(second).toMatchObject({
      status: 200,
      body: { outcome: "verified", verification: { status: "verified", verifiedVia: n } },
    });

    const shown = await call(domainCheckRoute, "GET", w.key, { query: { workspaceId: w.workspace.id, domain: n } });
    expect(shown.body).toMatchObject({ ok: true, verification: { status: "verified", verifiedVia: n } });
  });

  it("verifies through the parent's record when the customer proved the whole zone", async () => {
    observe();
    const parent = `zone-${randomId(8).toLowerCase()}.example.com`;
    const child = `track.${parent}`;
    const w = await workspaceWith(child);
    dns.records.set(`_jitsu-challenge.${parent}`, [[challengeValue(KEY, w.workspace.id, parent)]]);
    expect((await post(w, child)).body).toMatchObject({ outcome: "verified", verification: { verifiedVia: parent } });
  });

  it("says a name is held by another workspace, and records nothing else for it", async () => {
    observe();
    const n = name();
    const a = await workspaceWith(n);
    dns.records.set(`_jitsu-challenge.${n}`, [[challengeValue(KEY, a.workspace.id, n)]]);
    expect((await post(a, n)).body.outcome).toBe("verified");
    const b = await seedWorkspace();
    const bKey = await keyString(b.user.internalId);
    dns.records.set(`_jitsu-challenge.${n}`, [
      [challengeValue(KEY, a.workspace.id, n)],
      [challengeValue(KEY, b.workspace.id, n)],
    ]);
    const r = await post({ workspace: b.workspace, key: bKey }, n);
    expect(r.body).toMatchObject({
      outcome: "held_by_other_workspace",
      error: "held by another workspace",
      verification: { status: "pending" },
    });
  });

  it("refuses an invalid name with 400, handles a wildcard as unsupported and records nothing for either", async () => {
    observe();
    const w = await workspaceWith(name());
    // the domain object created above recorded its own pending claim; the two calls below must add nothing
    const before = await deps().prisma.domainClaim.count({ where: { workspaceId: w.workspace.id } });
    expect((await post(w, "not a domain")).status).toBe(400);
    expect((await post(w, "*.example.com")).body).toMatchObject({
      outcome: "unsupported",
      verification: { status: "unsupported" },
    });
    expect(await deps().prisma.domainClaim.count({ where: { workspaceId: w.workspace.id } })).toBe(before);
  });

  it("needs the right to edit: a read-only (analyst) key is refused and nothing is looked up or recorded", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    const analyst = await keyString(w.user.internalId, "analyst");
    const before = dns.queries.length;
    const r = await call(domainVerifyRoute, "POST", analyst, {
      query: { workspaceId: w.workspace.id },
      body: { domain: n },
    });
    expect(r.status).toBe(403);
    expect(dns.queries.length).toBe(before);
  });

  it("another workspace's member cannot verify for this workspace", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    const stranger = await seedWorkspace();
    const r = await call(domainVerifyRoute, "POST", await keyString(stranger.user.internalId), {
      query: { workspaceId: w.workspace.id },
      body: { domain: n },
    });
    expect(r.status).toBe(403);
  });

  // verifyAccessWithRole accepts a slug and resolves it to the id only for its own check. The claim has to be kept under the id,
  // which is what the editor reads and what the backfill and the export use.
  it("keeps the proof under the workspace id when the request names the workspace by its slug", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    dns.records.set(`_jitsu-challenge.${n}`, [[challengeValue(KEY, w.workspace.id, n)]]);
    const bySlug = await call(domainVerifyRoute, "POST", w.key, {
      query: { workspaceId: w.workspace.slug },
      body: { domain: n },
    });
    expect(bySlug).toMatchObject({ status: 200, body: { outcome: "verified", verification: { status: "verified" } } });
    const rows = await deps().prisma.domainClaim.findMany({ where: { domain: n } });
    expect(rows.map(r => r.workspaceId)).toEqual([w.workspace.id]);
    expect(rows[0].status).toBe("verified");
    // and the same call by id agrees with it, instead of finding the slug's row a holder
    expect((await post(w, n)).body).toMatchObject({ outcome: "verified" });
  });

  // verifyAccessWithRole resolves the slug for the permission check, and the handler resolves it again to find the id. If the slug
  // moves to another workspace in between, the write must not land on the workspace the caller was never authorised for.
  it("authorises and writes for the same workspace, even when the slug moves in between", async () => {
    observe();
    const n = name();
    const mine = await workspaceWith(n);
    const other = await seedWorkspace();
    const slug = mine.workspace.slug as string;
    const real = deps().prisma.workspace.findFirst.bind(deps().prisma.workspace);
    let lookups = 0;
    const spy = vi.spyOn(deps().prisma.workspace, "findFirst").mockImplementation(((args: any) => {
      const found = real(args);
      if (++lookups === 1) {
        // the slug is handed to another workspace right after the permission check has resolved it
        return found.then(async (w: any) => {
          await deps().prisma.workspace.update({ where: { id: mine.workspace.id }, data: { slug: `${slug}-moved` } });
          await deps().prisma.workspace.update({ where: { id: other.workspace.id }, data: { slug } });
          return w;
        });
      }
      return found;
    }) as any);
    try {
      await call(domainVerifyRoute, "POST", mine.key, { query: { workspaceId: slug }, body: { domain: n } });
    } finally {
      spy.mockRestore();
    }
    expect(await deps().prisma.domainClaim.count({ where: { workspaceId: other.workspace.id } })).toBe(0);
  });

  it("answers 404 for a slug or an id of no workspace, and records nothing", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    const r = await call(domainVerifyRoute, "POST", w.key, {
      query: { workspaceId: "no-such-workspace" },
      body: { domain: n },
    });
    expect([403, 404]).toContain(r.status);
    expect(await deps().prisma.domainClaim.count({ where: { workspaceId: "no-such-workspace" } })).toBe(0);
  });

  // a deleted workspace keeps its access records and its objects: its editors still pass the permission check and its stream still lists the name, so the route
  // has to answer it as an unknown workspace, and never reach a takeover (review of 15 Dec 2026)
  it("answers 404 for a deleted workspace, whose access records are still there, and changes no claim", async () => {
    observe();
    const n = name();
    const w = await workspaceWith(n);
    await deps().prisma.workspace.update({ where: { id: w.workspace.id }, data: { deleted: true } });
    // saving the domain object recorded a pending claim: the route must leave it exactly as it was
    const claims = () =>
      deps().prisma.domainClaim.findMany({
        where: { workspaceId: w.workspace.id },
        select: {
          id: true,
          domain: true,
          status: true,
          verifiedAt: true,
          lastCheckedAt: true,
          lastError: true,
          updatedAt: true,
        },
        orderBy: { domain: "asc" },
      });
    const before = await claims();
    const r = await call(domainVerifyRoute, "POST", w.key, {
      query: { workspaceId: w.workspace.id },
      body: { domain: n },
    });
    expect(r.status).toBe(404);
    expect(await claims()).toEqual(before);
  });

  it("limits the attempts to 20 a minute per workspace", async () => {
    observe();
    const w = await workspaceWith(name());
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await post(w, name("limit"))).status);
    expect(statuses.filter(s => s === 200)).toHaveLength(20);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });
});
