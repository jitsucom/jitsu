import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { startDnsServer } from "./support/dns-server";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { challengeValue } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: a name held (verified) by another workspace is taken over WHEN THE STREAM IS SAVED, if the new workspace proves it in DNS and the
// holder's proof is gone. Nothing happens before the save, so cancelling the form changes nothing, and the API and the CLI get the same behaviour.
// A holder that still proves its name, a grandfathered holder, and a workspace that does not prove the name all keep the save refused.
const ingress = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  customDomainCnames: ["cname.jitsu.test"],
  checkOrAddToIngress: async (domain: string) => {
    ingress.calls.push(domain);
    return { status: "ok" };
  },
}));

const KEY = "save-takeover-key";
let dns: Awaited<ReturnType<typeof startDnsServer>>;
beforeAll(async () => {
  dns = await startDnsServer();
});
afterAll(async () => dns.close());
beforeEach(() => {
  ingress.calls.length = 0;
  dns.records.clear();
});
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
function enforce() {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
  vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", dns.address);
}
async function oneOwnerIndex() {
  await prisma().$executeRawUnsafe(readFileSync(path.join(__dirname, "../../prisma/domain-claim.sql"), "utf8"));
}
const host = (n: string) => `_jitsu-challenge.${n}`;
const rowOf = (workspaceId: string, domain: string) =>
  prisma().domainClaim.findUnique({ where: { workspaceId_domain: { workspaceId, domain } } });
const save = (w: Awaited<ReturnType<typeof seedWorkspace>>, domain: string) =>
  svc().create(w.user, w.workspace.id, "stream", { name: `site-${id()}`, domains: [domain] }, { generateId: true });
const streamsOf = (workspaceId: string) =>
  prisma().configurationObject.count({ where: { workspaceId, type: "stream", deleted: false } });

async function holderOf(n: string, status: "verified" | "grandfathered" = "verified") {
  const a = await seedWorkspace();
  await prisma().domainClaim.create({
    data:
      status === "verified"
        ? {
            workspaceId: a.workspace.id,
            domain: n,
            status,
            verifiedAt: new Date(),
            verifiedVia: n,
            verifiedValue: challengeValue(KEY, a.workspace.id, n),
          }
        : { workspaceId: a.workspace.id, domain: n, status, verifiedAt: new Date() },
  });
  return a;
}

describe("saving a stream with a name that another workspace has verified (enforce)", () => {
  it("takes the name over and saves, when the new workspace proves it and the holder's proof is gone", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `lapsed-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    await expect(save(b, n)).resolves.toBeTruthy();
    expect(await streamsOf(b.workspace.id)).toBe(1);
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "pending", verifiedValue: null });
    expect(ingress.calls).toContain(n); // and it is provisioned, as it is verified now
  });

  it("keeps the save refused, and the holder's claim, when the holder still proves the name", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `still-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, a.workspace.id, n)], [challengeValue(KEY, b.workspace.id, n)]]);
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(await streamsOf(b.workspace.id)).toBe(0);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  it("keeps the save refused when the new workspace does not prove the name", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `noproof-${id()}.example.com`;
    const a = await holderOf(n);
    const b = await seedWorkspace();
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(await streamsOf(b.workspace.id)).toBe(0);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  it("does not even look in DNS for a grandfathered holder: it has no proof to lapse", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `grand-${id()}.example.com`;
    const a = await holderOf(n, "grandfathered");
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const before = dns.queries.length;
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(dns.queries.length).toBe(before);
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "grandfathered" });
  });

  it("does not try a takeover while the mode is observe: the save is refused without a DNS lookup", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
    vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", dns.address);
    await oneOwnerIndex();
    const n = `observe-${id()}.example.com`;
    const a = await holderOf(n);
    await prisma().configurationObject.create({
      data: { workspaceId: a.workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    const b = await seedWorkspace();
    dns.records.set(host(n), [[challengeValue(KEY, b.workspace.id, n)]]);
    const before = dns.queries.length;
    await expect(save(b, n)).rejects.toThrow(/already in use/);
    expect(dns.queries.length).toBe(before);
  });

  it("limits the attempts like the verify route: the 21st takeover attempt of a workspace in a minute is refused without a lookup", async () => {
    enforce();
    await oneOwnerIndex();
    const b = await seedWorkspace();
    const messages: string[] = [];
    for (let i = 0; i < 22; i++) {
      const n = `many-${i}-${id()}.example.com`;
      await holderOf(n);
      await save(b, n).catch(e => messages.push(String(e.message)));
    }
    expect(messages).toHaveLength(22);
    expect(messages.slice(0, 20).every(m => /already in use/.test(m))).toBe(true);
    expect(messages[21]).toMatch(/Too many/);
  });
});
