import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { getExport } from "../../pages/api/admin/export/[name]";
import domainsRoute from "../../pages/api/admin/domains";
import { backfillGrandfathered } from "../../lib/server/domain-backfill";
import { backfillCompleted } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: a backfill that serves nothing must not arm enforcement. This file has its own database, so no backfill has finished in it.
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const prisma = () => deps().prisma;
async function streamWith(domain: string) {
  const { workspace } = await seedWorkspace();
  const stream = await prisma().configurationObject.create({
    data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [domain] } },
  });
  return { workspace, stream };
}
async function exportedDomains(streamId: string): Promise<string[] | undefined> {
  const chunks: string[] = [];
  await getExport("streams-with-destinations").data({ write: s => void chunks.push(s) });
  const rows: any[] = JSON.parse(chunks.join(""));
  return rows.find(r => r.id === streamId)?.stream?.domains;
}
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

describe("a backfill that serves nothing", () => {
  it("does not arm enforcement: when two workspaces list the only hostname, nobody is grandfathered and enforce still behaves as observe", async () => {
    const shared = `shared-${randomId(8).toLowerCase()}.example.com`;
    const a = await streamWith(shared);
    const b = await streamWith(shared);

    const report = await backfillGrandfathered(prisma(), { dryRun: false });
    expect(report.conflicts.map(c => c.domain)).toEqual([shared]);
    expect(report.grandfathered).toEqual([]);
    expect(await prisma().domainClaim.count({ where: { status: { in: ["verified", "grandfathered"] } } })).toBe(0);
    // nothing was served, so the backfill has not left what the circuit breaker needs to tell "revoked" from "never filled"
    expect(await backfillCompleted(prisma())).toBe(false);

    vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "guard-key");
    expect(await exportedDomains(a.stream.id)).toEqual([shared]);
    expect(await exportedDomains(b.stream.id)).toEqual([shared]);
    expect((await ask(shared)).status).toBe(200);
  });
});
