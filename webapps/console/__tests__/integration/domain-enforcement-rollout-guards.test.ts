import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { getExport, notModified } from "../../pages/api/admin/export/[name]";
import domainsRoute from "../../pages/api/admin/domains";

// JITSU-304 phase 2, the guards that make switching DOMAIN_VERIFICATION on and off survivable. This file has its own database, so the claim
// table starts empty; the first tests rely on that, so they come first and the later ones add claims.
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const prisma = () => deps().prisma;
const name = (label = "t") => `${label}-${randomId(8).toLowerCase()}.example.com`;
function mode(m: "off" | "observe" | "enforce") {
  vi.stubEnv("DOMAIN_VERIFICATION", m);
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "guard-key");
}
async function streamWith(domain: string) {
  const { workspace } = await seedWorkspace();
  const stream = await prisma().configurationObject.create({
    data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [domain] } },
  });
  return { workspace, stream };
}
const claim = (workspaceId: string, domain: string, status: string) =>
  prisma().domainClaim.create({
    data: { workspaceId, domain, status, verifiedAt: status === "pending" ? null : new Date() },
  });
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

describe("enforce with no served claim at all (the backfill has not run)", () => {
  // Without the guard the export carried no custom domain of any workspace and Caddy refused every certificate.
  it("exports every name, as in observe, instead of withholding all of them", async () => {
    expect(await prisma().domainClaim.count()).toBe(0);
    const n = name("empty");
    const { stream } = await streamWith(n);
    mode("enforce");
    expect(await exportedDomains(stream.id)).toEqual([n]);
  });

  it("answers the Caddy ask route as in observe: a name that a stream lists is ok", async () => {
    expect(await prisma().domainClaim.count()).toBe(0);
    const n = name("caddy-empty");
    await streamWith(n);
    mode("enforce");
    const out = await ask(n);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true });
  });

  it("keeps enforcing as soon as one claim is served: the other names are withheld again, in the export and at Caddy", async () => {
    const [proven, unproven] = [name("proven"), name("unproven")];
    const a = await streamWith(proven);
    const b = await streamWith(unproven);
    await claim(a.workspace.id, proven, "verified");
    mode("enforce");
    expect(await exportedDomains(a.stream.id)).toEqual([proven]);
    expect((await exportedDomains(b.stream.id)) ?? []).toEqual([]);
    expect((await ask(proven)).status).toBe(200);
    expect((await ask(unproven)).status).toBe(404);
  });

  it("a pending claim alone does not count as served: with only pending claims enforce still behaves as observe", async () => {
    // a fresh database is not possible inside one file, so this checks the rule on the function itself against a pending-only workspace
    const { enforceWouldServeNothing } = await import("../../lib/server/domain-verification");
    const calls: unknown[] = [];
    const fake: any = {
      domainClaim: {
        findFirst: async (args: any) => {
          calls.push(args.where);
          return null;
        },
      },
      // no backfill has finished in this database: nothing is served and nothing says that it should be
      globalProps: { findFirst: async () => null },
    };
    mode("enforce");
    expect(await enforceWouldServeNothing(fake)).toBe(true);
    expect(calls[0]).toEqual({ status: { in: ["verified", "grandfathered"] } });
  });
});

describe("Last-Modified of the streams export when DOMAIN_VERIFICATION is switched", () => {
  // Ingest sends the last time it saw as If-Modified-Since and keeps what it has on a 304. Changing the variable writes nothing, and leaving enforce can move the
  // maximum of the tables BACK, so without a periodic refresh the switch never reaches ingest.
  const SIX_MINUTES = 6 * 60 * 1000;
  const later = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + SIX_MINUTES);
  };

  it("a rollback from enforce to observe is picked up: a client holding the enforce time is not told 304", async () => {
    const n = name("rollback");
    const { workspace } = await streamWith(n);
    await new Promise(r => setTimeout(r, 1100));
    mode("enforce");
    await claim(workspace.id, n, "verified");
    const exp = getExport("streams-with-destinations");
    const held = (await exp.lastModified())!;
    mode("observe");
    later();
    const afterRollback = (await exp.lastModified())!;
    expect(notModified(held, afterRollback)).toBe(false);
  });

  it("an activation from observe to enforce is picked up: a client holding the observe time is not told 304", async () => {
    const n = name("activate");
    const { workspace } = await streamWith(n);
    await claim(workspace.id, n, "verified");
    await new Promise(r => setTimeout(r, 1100));
    await streamWith(name("other"));
    const exp = getExport("streams-with-destinations");
    mode("observe");
    const held = (await exp.lastModified())!;
    mode("enforce");
    later();
    const afterFlip = (await exp.lastModified())!;
    expect(notModified(held, afterFlip)).toBe(false);
  });

  it("a recent change is still reported as it is: the time follows the data while nothing is stale", async () => {
    const { workspace } = await streamWith(name("recent"));
    const exp = getExport("streams-with-destinations");
    mode("observe");
    const before = (await exp.lastModified())!;
    await new Promise(r => setTimeout(r, 20));
    await claim(workspace.id, name("late"), "pending");
    expect((await exp.lastModified())!.getTime()).toBe(before.getTime());
  });
});
