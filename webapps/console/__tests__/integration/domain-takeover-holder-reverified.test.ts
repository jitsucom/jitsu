import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import {
  applyTakeover,
  challengeValue,
  HolderChanged,
  planTakeover,
  verifyClaim,
  type TxtResolver,
} from "../../lib/server/domain-verification";

// JITSU-304 phase 2: a takeover is planned outside the transaction (it looks in DNS) and applied inside it. The plan says the holder's proof is gone. If the
// holder restores the same TXT record and verifies again before the takeover commits, its claim keeps every field the demotion used to compare (status, via,
// value) and only its revision moves: the demotion must notice, or a holder that has just proven its name loses it (review of 15 Dec 2026).
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => vi.unstubAllEnvs());

const KEY = "takeover-reverify-key";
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
async function workspaceWith(domain: string) {
  const { workspace } = await seedWorkspace();
  await prisma().configurationObject.create({
    data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [domain] } },
  });
  return workspace;
}
const claimOf = (workspaceId: string, domain: string) =>
  prisma().domainClaim.findUnique({ where: { workspaceId_domain: { workspaceId, domain } } });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("a takeover that is planned while the holder's proof is gone", () => {
  it("does not demote a holder that verified again before the takeover committed", async () => {
    enforce();
    const n = name("reverify");
    const holder = await workspaceWith(n);
    const taker = await workspaceWith(n);
    const holderRecord = challengeValue(KEY, holder.id, n);
    const holderDns = hosting({ [`_jitsu-challenge.${n}`]: [holderRecord] });
    expect((await verifyClaim(prisma(), holder.id, n, { resolver: holderDns, keys: [KEY] })).outcome).toBe("verified");
    const before = await claimOf(holder.id, n);
    expect(before?.status).toBe("verified");

    // the taker proves the name and the holder's record is not in DNS: a plan
    const takerDns = hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, taker.id, n)] });
    const plan = await planTakeover(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY] });
    expect(plan, "the holder's proof is gone, so the taker gets a plan").toBeDefined();

    // before the transaction of the save commits, the holder restores the very same record and verifies again
    await sleep(10);
    expect((await verifyClaim(prisma(), holder.id, n, { resolver: holderDns, keys: [KEY] })).outcome).toBe("verified");
    const reverified = await claimOf(holder.id, n);
    expect(reverified?.verifiedValue, "same proof").toBe(before?.verifiedValue);
    expect(reverified?.verifiedVia, "same name").toBe(before?.verifiedVia);
    expect(reverified?.updatedAt.getTime(), "only its revision moved").toBeGreaterThan(before!.updatedAt.getTime());

    await expect(prisma().$transaction(tx => applyTakeover(tx, taker.id, plan!))).rejects.toBeInstanceOf(HolderChanged);

    expect((await claimOf(holder.id, n))?.status, "the holder keeps the name it just proved").toBe("verified");
    expect((await claimOf(taker.id, n))?.status ?? "none", "the taker did not get it").not.toBe("verified");
  });

  it("still demotes a holder that did not change, so a real takeover goes through", async () => {
    enforce();
    const n = name("untouched");
    const holder = await workspaceWith(n);
    const taker = await workspaceWith(n);
    const holderDns = hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, holder.id, n)] });
    expect((await verifyClaim(prisma(), holder.id, n, { resolver: holderDns, keys: [KEY] })).outcome).toBe("verified");

    const takerDns = hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, taker.id, n)] });
    const plan = await planTakeover(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY] });
    expect(plan).toBeDefined();
    await prisma().$transaction(tx => applyTakeover(tx, taker.id, plan!));

    expect((await claimOf(holder.id, n))?.status, "the holder dropped to pending").toBe("pending");
    expect((await claimOf(taker.id, n))?.status, "the taker holds the name").toBe("verified");
  });
});
