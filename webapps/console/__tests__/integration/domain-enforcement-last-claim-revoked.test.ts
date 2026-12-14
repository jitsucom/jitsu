import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { getExport } from "../../pages/api/admin/export/[name]";
import domainsRoute from "../../pages/api/admin/domains";
import { changeClaim } from "../../lib/server/domain-claim-admin";
import { backfillGrandfathered } from "../../lib/server/domain-backfill";
import { backfillCompleted } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: revoking the last served claim must not switch enforcement off. This file has its own database, so the claim table
// holds only what the test below puts there.
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const prisma = () => deps().prisma;
const name = (label: string) => `${label}-${randomId(8).toLowerCase()}.example.com`;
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

const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "guard-key");
};

describe("enforce after the last served claim is revoked", () => {
  // The first test must run first: it needs a claim table that no backfill has touched.
  it("a dry run leaves no record of a finished backfill: with nothing served, enforce still behaves as observe", async () => {
    const n = name("dry");
    const { stream } = await streamWith(n);
    await backfillGrandfathered(prisma(), { dryRun: true });
    expect(await backfillCompleted(prisma())).toBe(false);
    enforce();
    expect(await exportedDomains(stream.id)).toEqual([n]);
    expect((await ask(n)).status).toBe(200);
    // the next test must start with no configured name that a backfill could serve
    await prisma().configurationObject.update({ where: { id: stream.id }, data: { deleted: true } });
  });

  it("keeps withholding the names that have no proof: revoking a claim is not the same as a backfill that has not run", async () => {
    const [proven, unproven] = [name("proven"), name("unproven")];
    const a = await streamWith(proven);
    // the backfill grandfathers what is configured now; the name listed after it has no claim and no proof
    await backfillGrandfathered(prisma(), { dryRun: false });
    expect(await backfillCompleted(prisma())).toBe(true);
    const b = await streamWith(unproven);
    enforce();

    // the state before the revoke: one name is served, the other is withheld
    expect(await exportedDomains(a.stream.id)).toEqual([proven]);
    expect((await exportedDomains(b.stream.id)) ?? []).toEqual([]);
    expect((await ask(unproven)).status).toBe(404);

    // a platform admin revokes the only served claim
    const change = await changeClaim(prisma(), "remove", a.workspace.id, proven);
    expect(change.after).toBe("pending");

    // the revoked name and the unproven one are both still withheld
    expect((await exportedDomains(a.stream.id)) ?? []).toEqual([]);
    expect((await exportedDomains(b.stream.id)) ?? []).toEqual([]);
    expect((await ask(proven)).status).toBe(404);
    expect((await ask(unproven)).status).toBe(404);
  });
});
