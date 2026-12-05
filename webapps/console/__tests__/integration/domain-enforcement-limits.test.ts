import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import domainVerifyRoute from "../../pages/api/[workspaceId]/domain-verify";
import { MAX_PENDING_CLAIMS } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: abuse limits. A workspace may have at most MAX_PENDING_CLAIMS names waiting for verification (enforce only), and the DNS checks
// of the verify route are limited per IP as well as per workspace. Real handlers and database; the ingress manager is a no-op.
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  customDomainCnames: ["cname.jitsu.test"],
  checkOrAddToIngress: async () => ({ status: "ok" }),
}));
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
const names = (count: number, tag = id()) => Array.from({ length: count }, (_, i) => `n${i}-${tag}.example.com`);
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "limits-key");
};
const saveStream = (w: Awaited<ReturnType<typeof seedWorkspace>>, domains: string[]) =>
  svc().create(w.user, w.workspace.id, "stream", { name: `site-${id()}`, domains }, { generateId: true });

describe("names waiting for verification, per workspace", () => {
  it("allows up to the limit and refuses the write that goes past it, leaving nothing of it behind", async () => {
    enforce();
    const w = await seedWorkspace();
    await saveStream(w, names(MAX_PENDING_CLAIMS));
    const extra = names(1, "over");
    await expect(saveStream(w, extra)).rejects.toThrow(String(MAX_PENDING_CLAIMS));
    expect(await prisma().domainClaim.count({ where: { workspaceId: w.workspace.id, domain: extra[0] } })).toBe(0);
    expect(
      await prisma().configurationObject.count({
        where: { workspaceId: w.workspace.id, type: "stream", deleted: false },
      })
    ).toBe(1);
  });

  // A configured name can have no claim row (a backfill conflict left it out). It is withheld all the same, so it waits like a pending one.
  it("counts the configured names that have no claim at all, and not those that are served", async () => {
    enforce();
    const w = await seedWorkspace();
    const unclaimed = names(MAX_PENDING_CLAIMS, "unclaimed");
    await prisma().configurationObject.create({
      data: { workspaceId: w.workspace.id, type: "stream", config: { name: "legacy", domains: unclaimed } },
    });
    // 50 names with no row: one more waiting name goes past the limit
    await expect(saveStream(w, names(1, "straw"))).rejects.toThrow(String(MAX_PENDING_CLAIMS));
    // the same names served: they do not count
    await prisma().domainClaim.createMany({
      data: unclaimed.map(domain => ({
        workspaceId: w.workspace.id,
        domain,
        status: "grandfathered",
        verifiedAt: new Date(),
      })),
    });
    await expect(saveStream(w, names(2, "after"))).resolves.toBeTruthy();
  });

  it("does not count names that are verified or grandfathered, nor names of objects that were deleted", async () => {
    enforce();
    const w = await seedWorkspace();
    const proven = names(MAX_PENDING_CLAIMS + 5, "proven");
    await prisma().configurationObject.create({
      data: { workspaceId: w.workspace.id, type: "stream", config: { name: "old", domains: proven } },
    });
    await prisma().domainClaim.createMany({
      data: proven.map(domain => ({
        workspaceId: w.workspace.id,
        domain,
        status: "grandfathered",
        verifiedAt: new Date(),
      })),
    });
    const stale = names(MAX_PENDING_CLAIMS, "stale");
    await prisma().configurationObject.create({
      data: { workspaceId: w.workspace.id, type: "stream", deleted: true, config: { name: "gone", domains: stale } },
    });
    await prisma().domainClaim.createMany({ data: stale.map(domain => ({ workspaceId: w.workspace.id, domain })) });
    await expect(saveStream(w, names(3, "fresh"))).resolves.toBeTruthy();
  });

  it("is not applied while the mode is observe or off", async () => {
    const w = await seedWorkspace();
    await expect(saveStream(w, names(MAX_PENDING_CLAIMS + 5))).resolves.toBeTruthy();
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "limits-key");
    const w2 = await seedWorkspace();
    await expect(saveStream(w2, names(MAX_PENDING_CLAIMS + 5))).resolves.toBeTruthy();
  });
});

describe("verification checks, per IP", () => {
  async function post(key: string, workspaceId: string, domain: string, ip: string, socketAddress = ip) {
    const out = { status: 200 };
    const res: any = {
      status(code: number) {
        out.status = code;
        return this;
      },
      json() {
        return this;
      },
      send() {
        return this;
      },
      setHeader() {},
      getHeader() {},
      end() {},
    };
    await domainVerifyRoute(
      {
        method: "POST",
        headers: { host: "localhost", authorization: `Bearer ${key}`, "x-forwarded-for": ip },
        query: { workspaceId },
        body: { domain },
        cookies: {},
        url: "/",
        socket: { remoteAddress: socketAddress },
      } as any,
      res
    );
    return out.status;
  }

  it("stops one address after 60 checks a minute, whichever workspace they are for, and not another address", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "limits-key");
    vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", "127.0.0.1:1");
    const workspaces = await Promise.all(Array.from({ length: 4 }, () => seedWorkspace()));
    const keys = await Promise.all(
      workspaces.map(async w => {
        const secret = randomId(24);
        const token = await prisma().userApiToken.create({
          data: { hint: "x***", hash: createHash(secret), userId: w.user.internalId },
        });
        return `${token.id}:${secret}`;
      })
    );
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    const statuses: number[] = [];
    for (let i = 0; i < 62; i++) {
      const k = i % workspaces.length;
      statuses.push(await post(keys[k], workspaces[k].workspace.id, `ip${i}-${id()}.example.com`, ip));
    }
    expect(statuses.filter(s => s === 429).length).toBeGreaterThan(0);
    expect(statuses.slice(0, 60).every(s => s !== 429)).toBe(true);
    expect(statuses.slice(60)).toEqual([429, 429]);
    expect(await post(keys[0], workspaces[0].workspace.id, `other-${id()}.example.com`, "198.51.100.7")).not.toBe(429);
  }, 120_000);

  // X-Forwarded-For is whatever the caller writes. The address is the one the connection comes from (or a valid X-Real-IP, which the ingress sets),
  // so a different forwarded address on every request does not start a new count.
  it("is not partitioned by an X-Forwarded-For the caller chooses", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "limits-key");
    vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", "127.0.0.1:1");
    const workspaces = await Promise.all(Array.from({ length: 4 }, () => seedWorkspace()));
    const keys = await Promise.all(
      workspaces.map(async w => {
        const secret = randomId(24);
        const token = await prisma().userApiToken.create({
          data: { hint: "x***", hash: createHash(secret), userId: w.user.internalId },
        });
        return `${token.id}:${secret}`;
      })
    );
    const socket = `192.0.2.${Math.floor(Math.random() * 200) + 1}`;
    const statuses: number[] = [];
    for (let i = 0; i < 62; i++) {
      const k = i % workspaces.length;
      statuses.push(
        await post(keys[k], workspaces[k].workspace.id, `xff${i}-${id()}.example.com`, `10.9.${i}.1`, socket)
      );
    }
    expect(statuses.slice(60)).toEqual([429, 429]);
  }, 120_000);
});
