import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { startDnsServer } from "./support/dns-server";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { writeClaimingDomains } from "../../lib/server/custom-domains";
import {
  challengeValue,
  claimState,
  recordPendingClaims,
  verificationInfo,
  verifyClaim,
  type TxtResolver,
} from "../../lib/server/domain-verification";

// JITSU-304 phase 0: claims are recorded and checked, nothing is withheld. Real database; the resolver is a stub except in the
// last describe, where the real resolver talks to a real (local) DNS server.

afterEach(() => vi.unstubAllEnvs());

const KEY = "integration-key";
const name = (label = "t") => `${label}-${randomId(8).toLowerCase()}.example.com`;
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
const rows = (workspaceId: string) =>
  deps().prisma.domainClaim.findMany({ where: { workspaceId }, orderBy: { domain: "asc" } });

/** A resolver that holds the given values at the given challenge hosts. */
function hosting(records: Record<string, string[]>): TxtResolver {
  return async host => {
    const values = records[host];
    if (!values) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return values.map(v => [v]);
  };
}

async function applyOneOwnerIndex() {
  const sql = readFileSync(path.join(__dirname, "../../prisma/domain-claim.sql"), "utf8");
  await deps().prisma.$executeRawUnsafe(sql);
}

describe("verifyClaim", () => {
  it("records a proof found at the name itself: verified, with where and what matched", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    const value = challengeValue(KEY, workspace.id, n);
    const at = new Date("2026-11-25T10:00:00Z");
    const r = await verifyClaim(deps().prisma, workspace.id, n, {
      resolver: hosting({ [`_jitsu-challenge.${n}`]: [value] }),
      keys: [KEY],
      now: at,
    });
    expect(r).toEqual({ outcome: "verified" });
    expect(await rows(workspace.id)).toMatchObject([
      {
        domain: n,
        status: "verified",
        verifiedVia: n,
        verifiedValue: value,
        verifiedAt: at,
        lastCheckedAt: at,
        lastError: null,
      },
    ]);
  });

  it("verifies a child through its parent's record and remembers that the parent was the proof", async () => {
    const { workspace } = await seedWorkspace();
    const parent = `p-${randomId(8).toLowerCase()}.example.com`;
    const child = `track.${parent}`;
    await verifyClaim(deps().prisma, workspace.id, child, {
      resolver: hosting({ [`_jitsu-challenge.${parent}`]: [challengeValue(KEY, workspace.id, parent)] }),
      keys: [KEY],
    });
    expect(await claimState(deps().prisma, workspace.id, child)).toMatchObject({
      status: "verified",
      verifiedVia: parent,
    });
  });

  it("without a proof the claim stays pending, and the check is remembered; with a failing lookup the error is kept", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    expect(await verifyClaim(deps().prisma, workspace.id, n, { resolver: hosting({}), keys: [KEY] })).toEqual({
      outcome: "not_found",
    });
    expect(await claimState(deps().prisma, workspace.id, n)).toMatchObject({
      status: "pending",
      lastCheckedAt: expect.any(Date),
    });
    const broken: TxtResolver = async () => {
      throw Object.assign(new Error("x"), { code: "ESERVFAIL" });
    };
    const r = await verifyClaim(deps().prisma, workspace.id, n, { resolver: broken, keys: [KEY] });
    expect(r.outcome).toBe("error");
    expect(await claimState(deps().prisma, workspace.id, n)).toMatchObject({
      status: "pending",
      lastError: expect.stringContaining("ESERVFAIL"),
    });
  });

  it("is repeatable, and does not downgrade a verified claim whose record later disappears (no lapse in v1)", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    const ok = hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, workspace.id, n)] });
    await verifyClaim(deps().prisma, workspace.id, n, { resolver: ok, keys: [KEY] });
    await verifyClaim(deps().prisma, workspace.id, n, { resolver: ok, keys: [KEY] });
    expect(await rows(workspace.id)).toHaveLength(1);
    await verifyClaim(deps().prisma, workspace.id, n, { resolver: hosting({}), keys: [KEY] });
    expect(await claimState(deps().prisma, workspace.id, n)).toMatchObject({ status: "verified" });
  });

  it("writes nothing for a wildcard or a single label", async () => {
    const { workspace } = await seedWorkspace();
    expect(
      await verifyClaim(deps().prisma, workspace.id, "*.example.com", { resolver: hosting({}), keys: [KEY] })
    ).toEqual({ outcome: "unsupported" });
    expect(await verifyClaim(deps().prisma, workspace.id, "localhost", { resolver: hosting({}), keys: [KEY] })).toEqual(
      { outcome: "unsupported" }
    );
    expect(await rows(workspace.id)).toEqual([]);
  });

  it("does not take a name that another workspace holds verified: the second stays pending and says why", async () => {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const n = name();
    const proofFor = (ws: string) => hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, ws, n)] });
    expect(
      await verifyClaim(deps().prisma, a.workspace.id, n, { resolver: proofFor(a.workspace.id), keys: [KEY] })
    ).toEqual({ outcome: "verified" });
    const r = await verifyClaim(deps().prisma, b.workspace.id, n, { resolver: proofFor(b.workspace.id), keys: [KEY] });
    expect(r).toEqual({ outcome: "held_by_other_workspace", error: "held by another workspace" });
    expect(await claimState(deps().prisma, b.workspace.id, n)).toMatchObject({
      status: "pending",
      lastError: "held by another workspace",
    });
    expect(await claimState(deps().prisma, a.workspace.id, n)).toMatchObject({ status: "verified" });
  });

  // isDomainAvailable lets a name go when its workspace is deleted (the objects stay in the table, but no longer route). A claim row
  // of that workspace must not hold the name either: the new owner could otherwise never verify it, and the one-owner index would
  // refuse the second row for good.
  it("does not let the claim of a deleted workspace hold the name: the new owner verifies it, and the old row is released", async () => {
    const old = await seedWorkspace();
    const next = await seedWorkspace();
    const n = name("reused");
    expect(
      await verifyClaim(deps().prisma, old.workspace.id, n, {
        resolver: hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, old.workspace.id, n)] }),
        keys: [KEY],
      })
    ).toEqual({ outcome: "verified" });
    await applyOneOwnerIndex();
    await deps().prisma.workspace.update({ where: { id: old.workspace.id }, data: { deleted: true } });

    const r = await verifyClaim(deps().prisma, next.workspace.id, n, {
      resolver: hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, next.workspace.id, n)] }),
      keys: [KEY],
    });
    expect(r).toEqual({ outcome: "verified" });
    const all = await deps().prisma.domainClaim.findMany({ where: { domain: n } });
    expect(all.map(row => [row.workspaceId, row.status])).toEqual([[next.workspace.id, "verified"]]);
  });

  it("with the one-owner index, simultaneous proofs of one name give exactly one verified owner", async () => {
    await applyOneOwnerIndex();
    await applyOneOwnerIndex(); // safe to repeat
    for (let round = 0; round < 10; round++) {
      const a = await seedWorkspace();
      const b = await seedWorkspace();
      const n = name("race");
      const proofFor = (ws: string) => hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, ws, n)] });
      const results = await Promise.all([
        verifyClaim(deps().prisma, a.workspace.id, n, { resolver: proofFor(a.workspace.id), keys: [KEY] }),
        verifyClaim(deps().prisma, b.workspace.id, n, { resolver: proofFor(b.workspace.id), keys: [KEY] }),
      ]);
      expect(results.map(r => r.outcome).sort()).toEqual(["held_by_other_workspace", "verified"]);
      expect(await deps().prisma.domainClaim.count({ where: { domain: n, status: "verified" } })).toBe(1);
    }
  });

  it("the one-owner index refuses a second verified or grandfathered row for a name", async () => {
    await applyOneOwnerIndex();
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const n = name();
    await deps().prisma.domainClaim.create({
      data: { workspaceId: a.workspace.id, domain: n, status: "grandfathered" },
    });
    await expect(
      deps().prisma.domainClaim.create({ data: { workspaceId: b.workspace.id, domain: n, status: "verified" } })
    ).rejects.toMatchObject({ code: "P2002" });
    // pending rows are not limited: several workspaces may claim the same name before anyone proves it
    await deps().prisma.domainClaim.create({ data: { workspaceId: b.workspace.id, domain: n, status: "pending" } });
  });
});

describe("recordPendingClaims", () => {
  it("creates a pending row per distinct valid name, lower-cased, and skips wildcards and single labels", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    await recordPendingClaims(deps().prisma, workspace.id, [n.toUpperCase(), n, "*.example.com", "localhost"]);
    expect(await rows(workspace.id)).toMatchObject([{ domain: n, status: "pending" }]);
  });

  it("leaves an existing row exactly as it is, verified or not", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    const verifiedAt = new Date("2026-01-01T00:00:00Z");
    await deps().prisma.domainClaim.create({
      data: {
        workspaceId: workspace.id,
        domain: n,
        status: "verified",
        verifiedAt,
        verifiedVia: n,
        verifiedValue: "v",
      },
    });
    await recordPendingClaims(deps().prisma, workspace.id, [n]);
    expect(await rows(workspace.id)).toMatchObject([{ status: "verified", verifiedAt, verifiedValue: "v" }]);
  });
});

describe("claims are recorded when a stream or a domain object is written", () => {
  it("records them with DOMAIN_VERIFICATION=observe, for stream domains and domain objects alike", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    const { user, workspace } = await seedWorkspace();
    const s = name("stream");
    const d = name("domain");
    await svc().create(user, workspace.id, "stream", { name: "site", domains: [s] }, { generateId: true });
    await svc().create(user, workspace.id, "domain", { name: d }, { generateId: true });
    expect((await rows(workspace.id)).map(r => [r.domain, r.status]).sort()).toEqual(
      [
        [d, "pending"],
        [s, "pending"],
      ].sort()
    );
  });

  it("records nothing while it is off (the default)", async () => {
    const { user, workspace } = await seedWorkspace();
    await svc().create(user, workspace.id, "stream", { name: "site", domains: [name()] }, { generateId: true });
    await svc().create(user, workspace.id, "domain", { name: name() }, { generateId: true });
    expect(await rows(workspace.id)).toEqual([]);
  });

  it("is part of the write: when the write fails nothing is recorded", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    const { workspace } = await seedWorkspace();
    const full = await deps().prisma.workspace.findFirstOrThrow({ where: { id: workspace.id } });
    await expect(
      writeClaimingDomains(deps().prisma, full as any, "domain", { name: name() }, async () => {
        throw new Error("write failed");
      })
    ).rejects.toThrow("write failed");
    expect(await rows(workspace.id)).toEqual([]);
  });

  it("does not change a claim that is already verified when the object is saved again", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    const { user, workspace } = await seedWorkspace();
    const n = name();
    const created = await svc().create(
      user,
      workspace.id,
      "stream",
      { name: "site", domains: [n] },
      { generateId: true }
    );
    await deps().prisma.domainClaim.update({
      where: { workspaceId_domain: { workspaceId: workspace.id, domain: n } },
      data: { status: "verified", verifiedVia: n, verifiedValue: "v" },
    });
    await svc().update(user, workspace.id, "stream", created.id, { name: "renamed", domains: [n] });
    expect(await rows(workspace.id)).toMatchObject([{ status: "verified", verifiedValue: "v" }]);
  });
});

describe("verificationInfo", () => {
  it("is undefined while off, 'unconfigured' without a key, and shows the records for this workspace with a key", async () => {
    const { workspace } = await seedWorkspace();
    const n = `a.${name()}`;
    expect(await verificationInfo(deps().prisma, workspace.id, n)).toBeUndefined();
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    expect(await verificationInfo(deps().prisma, workspace.id, n)).toEqual({ status: "unconfigured" });
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
    const ancestors = [n.split(".").slice(1).join("."), "example.com"];
    expect(await verificationInfo(deps().prisma, workspace.id, n)).toEqual({
      status: "none",
      txt: { host: `_jitsu-challenge.${n}`, value: challengeValue(KEY, workspace.id, n) },
      ancestors: ancestors.map(scope => ({
        scope,
        host: `_jitsu-challenge.${scope}`,
        value: challengeValue(KEY, workspace.id, scope),
      })),
    });
    expect(await verificationInfo(deps().prisma, workspace.id, `*.${ancestors[0]}`)).toEqual({ status: "unsupported" });
  });
});

describe("over real DNS", () => {
  it("the real resolver finds the proof at a name, at a parent, and tells a missing record from a failing one", async () => {
    const dns = await startDnsServer();
    try {
      vi.stubEnv("DOMAIN_VERIFICATION_DNS_SERVERS", dns.address);
      const { workspace } = await seedWorkspace();
      const other = await seedWorkspace();
      const parent = `dns-${randomId(8).toLowerCase()}.example.com`;
      const child = `t.${parent}`;

      // nothing published yet
      expect(await verifyClaim(deps().prisma, workspace.id, child, { keys: [KEY] })).toEqual({ outcome: "not_found" });
      expect(dns.queries).toEqual([
        `_jitsu-challenge.${child}`,
        `_jitsu-challenge.${parent}`,
        "_jitsu-challenge.example.com",
      ]);

      // another workspace's value and an unrelated record at the parent: still nothing for us
      dns.records.set(`_jitsu-challenge.${parent}`, [["unrelated"], [challengeValue(KEY, other.workspace.id, parent)]]);
      expect(await verifyClaim(deps().prisma, workspace.id, child, { keys: [KEY] })).toEqual({ outcome: "not_found" });

      // ours, split over two strings like a long record in a provider's panel, placed at the parent
      const mine = challengeValue(KEY, workspace.id, parent);
      dns.records.set(`_jitsu-challenge.${parent}`, [["unrelated"], [mine.slice(0, 30), mine.slice(30)]]);
      expect(await verifyClaim(deps().prisma, workspace.id, child, { keys: [KEY] })).toEqual({ outcome: "verified" });
      expect(await claimState(deps().prisma, workspace.id, child)).toMatchObject({
        status: "verified",
        verifiedVia: parent,
      });

      // a failing lookup is reported as an error, not as "no record"
      const broken = `x.${parent}`;
      dns.failing.add(`_jitsu-challenge.${broken}`);
      dns.records.delete(`_jitsu-challenge.${parent}`);
      const r = await verifyClaim(deps().prisma, workspace.id, broken, { keys: [KEY] });
      expect(r.outcome).toBe("error");
      expect(r.error).toContain("ESERVFAIL");
    } finally {
      await dns.close();
    }
  });
});
