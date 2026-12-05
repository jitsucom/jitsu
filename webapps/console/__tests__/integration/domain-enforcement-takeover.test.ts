import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { challengeValue, verifyClaim, type TxtResolver } from "../../lib/server/domain-verification";

// JITSU-304 phase 2, rule 2: when workspace B proves a name that workspace A holds as VERIFIED, A is re-checked first. If the proof A was verified with
// is no longer in DNS, A's claim is dropped to pending and B's is recorded. If A still proves it, B is told the name is held. A grandfathered holder
// has no stored proof to re-check, so it stays (a platform admin can override it). A lookup that fails is not a lapse.
afterEach(() => vi.unstubAllEnvs());

const KEY = "takeover-key";
const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
};
async function oneOwnerIndex() {
  await prisma().$executeRawUnsafe(readFileSync(path.join(__dirname, "../../prisma/domain-claim.sql"), "utf8"));
}
/** DNS with the given values at the given challenge hosts; a host listed as an Error fails its lookup. */
function dns(table: Record<string, string[] | Error>): TxtResolver {
  return async host => {
    const answer = table[host];
    if (answer instanceof Error) throw answer;
    if (!answer) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return answer.map(v => [v]);
  };
}
async function holder(workspaceId: string, domain: string, value: string, via = domain) {
  return prisma().domainClaim.create({
    data: { workspaceId, domain, status: "verified", verifiedAt: new Date(), verifiedVia: via, verifiedValue: value },
  });
}
const rowOf = (workspaceId: string, domain: string) =>
  prisma().domainClaim.findUnique({ where: { workspaceId_domain: { workspaceId, domain } } });

describe("taking over a name from a holder that lapsed (enforce)", () => {
  it("records the new owner and drops the holder to pending when the holder's proof is no longer in DNS", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `lapsed-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await holder(a.workspace.id, n, challengeValue(KEY, a.workspace.id, n));
    const resolver = dns({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, b.workspace.id, n)] });
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toEqual({ outcome: "verified" });
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "pending", verifiedValue: null, verifiedVia: null });
    expect((await rowOf(a.workspace.id, n))!.lastError).toContain("no longer");
  });

  it("tells the new workspace the name is held when the holder still proves it", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `held-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    const proofA = challengeValue(KEY, a.workspace.id, n);
    await holder(a.workspace.id, n, proofA);
    const resolver = dns({ [`_jitsu-challenge.${n}`]: [proofA, challengeValue(KEY, b.workspace.id, n)] });
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
    expect(await rowOf(b.workspace.id, n)).toMatchObject({ status: "pending" });
  });

  it("re-checks the holder at the name it was verified through (an ancestor), not at the new workspace's name", async () => {
    enforce();
    await oneOwnerIndex();
    const zone = `zone-${id()}.example.com`;
    const n = `t.${zone}`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    const proofA = challengeValue(KEY, a.workspace.id, zone);
    await holder(a.workspace.id, n, proofA, zone);
    // A's proof is still at the zone, B proves the child itself
    const resolver = dns({
      [`_jitsu-challenge.${zone}`]: [proofA],
      [`_jitsu-challenge.${n}`]: [challengeValue(KEY, b.workspace.id, n)],
    });
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
  });

  it("does not take the name from a grandfathered holder, which has no stored proof to re-check", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `grand-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await prisma().domainClaim.create({
      data: { workspaceId: a.workspace.id, domain: n, status: "grandfathered", verifiedAt: new Date() },
    });
    const resolver = dns({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, b.workspace.id, n)] });
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "grandfathered" });
  });

  it("does not call a failing lookup a lapse: the holder keeps the name and the new workspace is told it is held", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `flaky-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    const proofB = challengeValue(KEY, b.workspace.id, n);
    await holder(a.workspace.id, n, challengeValue(KEY, a.workspace.id, n));
    let calls = 0;
    // B's own proof is found at the first lookup; the re-check of A's proof then fails with a server error
    const resolver: TxtResolver = async () => {
      if (++calls === 1) return [[proofB]];
      throw Object.assign(new Error("server failure"), { code: "ESERVFAIL" });
    };
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  // The lookup of the holder's proof runs before the write. An admin who grants the holder a grandfathered claim in between must not be undone.
  it("does not demote a holder that an admin granted a grandfathered claim while its proof was being looked up", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `race-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await holder(a.workspace.id, n, challengeValue(KEY, a.workspace.id, n));
    const proofB = challengeValue(KEY, b.workspace.id, n);
    // B's own proof is looked up first (the name and its parent), then the holder's proof is re-checked at the same host: that second look at the name is
    // where the admin's grant lands, and the record is not there
    const hostOfName = `_jitsu-challenge.${n}`;
    let looksAtName = 0;
    const resolver: TxtResolver = async host => {
      if (host !== hostOfName) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      if (++looksAtName === 1) return [[proofB]];
      await prisma().domainClaim.update({
        where: { workspaceId_domain: { workspaceId: a.workspace.id, domain: n } },
        data: { status: "grandfathered", verifiedValue: null, verifiedVia: null },
      });
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    };
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "grandfathered" });
  });

  it("does not call a failing lookup a lapse: the holder keeps the name and the new workspace is told it is held", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `flaky-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    const proofB = challengeValue(KEY, b.workspace.id, n);
    await holder(a.workspace.id, n, challengeValue(KEY, a.workspace.id, n));
    let calls = 0;
    // B's own proof is found at the first lookup; the re-check of A's proof then fails with a server error
    const resolver: TxtResolver = async () => {
      if (++calls === 1) return [[proofB]];
      throw Object.assign(new Error("server failure"), { code: "ESERVFAIL" });
    };
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  // The lookup of the holder's proof runs before the write. An admin who grants the holder a grandfathered claim in between must not be undone.
  it("does not demote a holder that an admin granted a grandfathered claim while its proof was being looked up", async () => {
    enforce();
    await oneOwnerIndex();
    const n = `race-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await holder(a.workspace.id, n, challengeValue(KEY, a.workspace.id, n));
    const proofB = challengeValue(KEY, b.workspace.id, n);
    let lookups = 0;
    const resolver: TxtResolver = async () => {
      if (++lookups === 1) return [[proofB]]; // B's own proof
      // while A's proof is being looked up: the admin grants A the name, and the record is not there
      await prisma().domainClaim.update({
        where: { workspaceId_domain: { workspaceId: a.workspace.id, domain: n } },
        data: { status: "grandfathered", verifiedValue: null, verifiedVia: null },
      });
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    };
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "grandfathered" });
    expect(await rowOf(b.workspace.id, n)).not.toMatchObject({ status: "verified" });
  });

  it("is not done while the mode is observe: the holder keeps the name even if its proof is gone", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
    await oneOwnerIndex();
    const n = `observe-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await holder(a.workspace.id, n, challengeValue(KEY, a.workspace.id, n));
    const resolver = dns({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, b.workspace.id, n)] });
    expect(await verifyClaim(prisma(), b.workspace.id, n, { resolver, keys: [KEY] })).toMatchObject({
      outcome: "held_by_other_workspace",
    });
    expect(await rowOf(a.workspace.id, n)).toMatchObject({ status: "verified" });
  });
});
