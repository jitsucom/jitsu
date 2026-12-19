import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import domainsRoute from "../../pages/api/admin/domains";
import { isNameServed } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: the ask route that Caddy calls before it issues a certificate says "ok" for a custom domain only when a workspace that lists it
// has proven it (verified or grandfathered) while DOMAIN_VERIFICATION=enforce. Real handler, real database.
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "caddy-key");
};

async function ask(domain: string) {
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
  await domainsRoute(
    { method: "GET", headers: { host: "localhost" }, query: { domain, token: "caddy" }, cookies: {}, url: "/" } as any,
    res
  );
  return out;
}
async function streamWith(domain: string, claimStatus?: string) {
  const { workspace } = await seedWorkspace();
  const stream = await prisma().configurationObject.create({
    data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [domain] } },
  });
  if (claimStatus) {
    await prisma().domainClaim.create({
      data: {
        workspaceId: workspace.id,
        domain,
        status: claimStatus,
        verifiedAt: claimStatus === "pending" ? null : new Date(),
      },
    });
  }
  return { workspace, stream };
}

describe("Caddy ask route under enforce", () => {
  it("says ok for a verified or a grandfathered name", async () => {
    enforce();
    for (const status of ["verified", "grandfathered"]) {
      const n = `${status}-${id()}.example.com`;
      await streamWith(n, status);
      expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
    }
  });

  it("answers 404 for a pending name and for a name with no claim, as if it were not there", async () => {
    enforce();
    const [pending, none] = [`pending-${id()}.example.com`, `none-${id()}.example.com`];
    await streamWith(pending, "pending");
    await streamWith(none);
    expect((await ask(pending)).status).toBe(404);
    expect((await ask(none)).status).toBe(404);
  });

  it("says ok when one of two workspaces that list the name has proven it, and not for the other's claim alone", async () => {
    enforce();
    const n = `two-${id()}.example.com`;
    await streamWith(n, "verified");
    await streamWith(n, "pending");
    expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
    const m = `one-${id()}.example.com`;
    await streamWith(m, "pending");
    const other = await seedWorkspace();
    await prisma().domainClaim.create({
      data: { workspaceId: other.workspace.id, domain: m, status: "verified", verifiedAt: new Date() },
    });
    expect((await ask(m)).status).toBe(404); // the verified claim belongs to a workspace that does not list it
  });

  it("leaves a stream's own data-domain subdomain alone", async () => {
    enforce();
    const { stream } = await streamWith(`x-${id()}.example.com`);
    expect(await ask(`${stream.id}.data.jitsu.test`)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("answers as before while the mode is observe or off, whatever the claims say", async () => {
    const n = `before-${id()}.example.com`;
    await streamWith(n, "pending");
    expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "caddy-key");
    expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
  });
});

// The export decides what ingest serves from the claims and from what a workspace lists (its streams AND its workspace domains, compared in the canonical
// spelling). The ask route has to answer the same way, or ingest serves a name for which Caddy refuses the certificate (review of 15 Dec 2026).
describe("Caddy ask route under enforce: the references are read as the export reads them", () => {
  async function workspaceWithClaim(domain: string, status = "verified") {
    const { workspace } = await seedWorkspace();
    await prisma().domainClaim.create({
      data: { workspaceId: workspace.id, domain, status, verifiedAt: new Date() },
    });
    return workspace;
  }

  it("says ok for a name that the workspace lists only as a workspace domain", async () => {
    enforce();
    const n = `wsdomain-${id()}.example.com`;
    const w = await workspaceWithClaim(n);
    await prisma().configurationObject.create({
      data: { workspaceId: w.id, type: "domain", config: { name: n } },
    });
    expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("says ok for a name that a stream lists in an older, mixed-case spelling, when the claim is in the canonical one", async () => {
    enforce();
    const n = `legacy-${id()}.example.com`;
    const w = await workspaceWithClaim(n);
    await prisma().configurationObject.create({
      data: {
        workspaceId: w.id,
        type: "stream",
        config: { name: "site", domains: [n.replace("legacy", "Legacy").replace("example", "Example")] },
      },
    });
    expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("answers 404 when the workspace that holds the claim does not list the name any more, or is deleted", async () => {
    enforce();
    const gone = `unlisted-${id()}.example.com`;
    const w1 = await workspaceWithClaim(gone);
    await prisma().configurationObject.create({
      data: { workspaceId: w1.id, type: "stream", config: { name: "site", domains: [gone] }, deleted: true },
    });
    expect((await ask(gone)).status).toBe(404);
    const deleted = `deleted-${id()}.example.com`;
    const w2 = await workspaceWithClaim(deleted);
    await prisma().configurationObject.create({
      data: { workspaceId: w2.id, type: "stream", config: { name: "site", domains: [deleted] } },
    });
    await prisma().workspace.update({ where: { id: w2.id }, data: { deleted: true } });
    expect((await ask(deleted)).status, "ingest does not export the names of a deleted workspace").toBe(404);
  });

  // The claim and the references are read together. Read apart, an administrator's revoke of a verified name that nobody lists, followed by a save of the name
  // with a pending claim, falls between the two reads: the first one sees the verified claim and the second one the new reference, and certification is allowed for a
  // name that was never configured and verified at the same time (review of 15 Dec 2026). The client below commits that change on another connection right after
  // the claim has been read, whichever client (or transaction of it) the read goes through.
  it("does not combine a claim read before a revoke with a reference saved after it", async () => {
    enforce();
    const n = `snapshot-${id()}.example.com`;
    const w = await workspaceWithClaim(n); // verified, and nobody lists the name
    let interfered = false;
    const interfere = async () => {
      if (interfered) return;
      interfered = true;
      await prisma().domainClaim.deleteMany({ where: { workspaceId: w.id, domain: n } });
      await prisma().domainClaim.create({ data: { workspaceId: w.id, domain: n, status: "pending" } });
      await prisma().configurationObject.create({
        data: { workspaceId: w.id, type: "stream", config: { name: "site", domains: [n] } },
      });
    };
    const wrap = (target: any): any =>
      new Proxy(target, {
        get(t, prop) {
          if (prop === "domainClaim") {
            return new Proxy(t.domainClaim, {
              get(c, p) {
                if (p === "findMany") {
                  return async (...args: any[]) => {
                    const rows = await c.findMany(...args);
                    await interfere();
                    return rows;
                  };
                }
                return typeof c[p] === "function" ? c[p].bind(c) : c[p];
              },
            });
          }
          if (prop === "$transaction") {
            return (fn: any, opts: any) => t.$transaction((tx: any) => fn(wrap(tx)), opts);
          }
          return typeof t[prop] === "function" ? t[prop].bind(t) : t[prop];
        },
      });
    expect(await isNameServed(wrap(prisma()), n)).toBe(false);
    expect(interfered, "the change did happen between the reads").toBe(true);
    // and with nothing in between, the same name is served once it is verified and listed (control)
    await prisma().domainClaim.update({
      where: { workspaceId_domain: { workspaceId: w.id, domain: n } },
      data: { status: "verified", verifiedAt: new Date() },
    });
    expect(await isNameServed(prisma(), n)).toBe(true);
  });

  it("after a takeover answers for the new holder, and not for the former holder that still lists the name", async () => {
    enforce();
    const n = `takeover-${id()}.example.com`;
    const former = await seedWorkspace();
    await prisma().configurationObject.create({
      data: { workspaceId: former.workspace.id, type: "stream", config: { name: "old", domains: [n] } },
    });
    await prisma().domainClaim.create({ data: { workspaceId: former.workspace.id, domain: n, status: "pending" } });
    expect((await ask(n)).status, "only the former holder lists it, and its claim is pending").toBe(404);
    const taker = await workspaceWithClaim(n);
    await prisma().configurationObject.create({
      data: { workspaceId: taker.id, type: "domain", config: { name: n } },
    });
    expect(await ask(n)).toMatchObject({ status: 200, body: { ok: true } });
  });
});
