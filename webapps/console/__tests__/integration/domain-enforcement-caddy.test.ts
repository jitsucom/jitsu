import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import domainsRoute from "../../pages/api/admin/domains";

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
