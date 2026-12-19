import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { getExport } from "../../pages/api/admin/export/[name]";
import domainsRoute from "../../pages/api/admin/domains";
import { changeClaim } from "../../lib/server/domain-claim-admin";
import {
  applyTakeover,
  challengeValue,
  claimsEverServed,
  SERVED_MARKER,
  verifyClaim,
  type TxtResolver,
} from "../../lib/server/domain-verification";

// JITSU-304 phase 2: the record that a claim has been served is written wherever a claim becomes served, not only by the backfill, so that
// revoking the first claim that was ever served cannot switch enforcement off. This file has its own database: the first test relies on a
// database where no claim has been served, and the later ones reset the record themselves.
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const KEY = "first-served-key";
const prisma = () => deps().prisma;
const name = (label: string) => `${label}-${randomId(8).toLowerCase()}.example.com`;
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
};
function hosting(records: Record<string, string[]>): TxtResolver {
  return async host => {
    const values = records[host];
    if (!values) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return values.map(v => [v]);
  };
}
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
// the database of this file is a throwaway: the record and the claims of an earlier test are cleared so that the next one starts from nothing
async function resetServedState() {
  await prisma().globalProps.deleteMany({ where: { name: SERVED_MARKER } });
  await prisma().domainClaim.deleteMany({});
}

describe("the first claim that is ever served", () => {
  it("a verification writes the record, and revoking that claim leaves enforcement on", async () => {
    expect(await claimsEverServed(prisma())).toBe(false);
    const proven = name("verified");
    const a = await streamWith(proven);
    const result = await verifyClaim(prisma(), a.workspace.id, proven, {
      resolver: hosting({ [`_jitsu-challenge.${proven}`]: [challengeValue(KEY, a.workspace.id, proven)] }),
      keys: [KEY],
    });
    expect(result.outcome).toBe("verified");
    expect(await claimsEverServed(prisma())).toBe(true);

    const unproven = name("unproven");
    const b = await streamWith(unproven);
    enforce();
    expect(await exportedDomains(a.stream.id)).toEqual([proven]);
    expect((await exportedDomains(b.stream.id)) ?? []).toEqual([]);

    await changeClaim(prisma(), "remove", a.workspace.id, proven);
    // the only served claim is gone: the revoked name and the unproven one are both still withheld
    expect((await exportedDomains(a.stream.id)) ?? []).toEqual([]);
    expect((await exportedDomains(b.stream.id)) ?? []).toEqual([]);
    expect((await ask(proven)).status).toBe(404);
    expect((await ask(unproven)).status).toBe(404);
  });

  it("an administrator's grant writes the record", async () => {
    await resetServedState();
    expect(await claimsEverServed(prisma())).toBe(false);
    const n = name("granted");
    const a = await streamWith(n);
    await changeClaim(prisma(), "grant", a.workspace.id, n);
    expect(await claimsEverServed(prisma())).toBe(true);
  });

  it("a takeover writes the record, in the transaction that records the new owner", async () => {
    await resetServedState();
    const n = name("taken");
    const holder = await streamWith(n);
    const taker = await streamWith(n);
    const claim = await prisma().domainClaim.create({
      data: {
        workspaceId: holder.workspace.id,
        domain: n,
        status: "verified",
        verifiedAt: new Date(),
        verifiedVia: n,
        verifiedValue: "old-proof",
      },
    });
    // the claim table has a served claim but the record is gone: as in a database that served claims before the record existed
    await prisma().globalProps.deleteMany({ where: { name: SERVED_MARKER } });
    expect(await claimsEverServed(prisma())).toBe(false);
    await prisma().$transaction(tx =>
      applyTakeover(tx, taker.workspace.id, {
        domain: n,
        holder: { id: claim.id, verifiedVia: n, verifiedValue: "old-proof", updatedAt: claim.updatedAt },
        proof: { via: n, value: "new-proof" },
      })
    );
    expect(await claimsEverServed(prisma())).toBe(true);
    const owner = await prisma().domainClaim.findFirst({ where: { domain: n, status: "verified" } });
    expect(owner?.workspaceId).toBe(taker.workspace.id);
  });

  it("a verification and its record are committed together: when the record cannot be written, the claim is not left served", async () => {
    await resetServedState();
    const n = name("atomic");
    const a = await streamWith(n);
    // a client whose record write fails, on the connection itself and inside a transaction taken from it
    const failingRecord = (real: any) => ({
      findFirst: (...args: any[]) => real.findFirst(...args),
      create: async () => {
        throw new Error("the record could not be written");
      },
    });
    const withFailingRecord = (client: any): any =>
      new Proxy(client, {
        get(target, key) {
          if (key === "globalProps") return failingRecord(target.globalProps);
          if (key === "$transaction") {
            return (fn: any, ...rest: any[]) => target.$transaction((tx: any) => fn(withFailingRecord(tx)), ...rest);
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    await expect(
      verifyClaim(withFailingRecord(prisma()), a.workspace.id, n, {
        resolver: hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, a.workspace.id, n)] }),
        keys: [KEY],
      })
    ).rejects.toThrow("the record could not be written");
    const row = await prisma().domainClaim.findUnique({
      where: { workspaceId_domain: { workspaceId: a.workspace.id, domain: n } },
    });
    // a claim that is served with no record is what lets the next revoke switch enforcement off
    expect(row?.status === "verified" || row?.status === "grandfathered").toBe(false);
    expect(await claimsEverServed(prisma())).toBe(false);
  });
});
