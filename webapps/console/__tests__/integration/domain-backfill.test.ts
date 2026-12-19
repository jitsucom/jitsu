import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { backfillGrandfathered } from "../../lib/server/domain-backfill";

// JITSU-304 phase 1: every claim that exists today becomes `grandfathered`, so enforcement cannot cut live customers off.
// Real database. The database is shared by the tests of this file, so every assertion looks only at the names of its own test.

afterEach(() => vi.restoreAllMocks());

const name = (label = "t") => `${label}-${randomId(8).toLowerCase()}.example.com`;
const prisma = () => deps().prisma;

async function stream(workspaceId: string, domains: string[], extra: { deleted?: boolean } = {}) {
  return prisma().configurationObject.create({
    data: { workspaceId, type: "stream", config: { name: "site", domains }, deleted: extra.deleted ?? false },
  });
}
async function domainObject(workspaceId: string, domain: string) {
  return prisma().configurationObject.create({
    data: { workspaceId, type: "domain", config: { name: domain }, deleted: false },
  });
}
const claim = (domain: string, workspaceId?: string) =>
  prisma().domainClaim.findFirst({ where: { domain, ...(workspaceId ? { workspaceId } : {}) } });
const claimsOf = (domain: string) =>
  prisma().domainClaim.findMany({ where: { domain }, orderBy: { workspaceId: "asc" } });
const run = (opts: Parameters<typeof backfillGrandfathered>[1] = {}) => backfillGrandfathered(prisma(), opts);
const mine = <T extends { domain: string }>(list: T[], names: string[]) => list.filter(x => names.includes(x.domain));

describe("backfillGrandfathered", () => {
  it("grandfathers a name used by a stream and a name used by a domain object, and says so in the report", async () => {
    const { workspace } = await seedWorkspace();
    const s = name("stream");
    const d = name("domain");
    await stream(workspace.id, [s]);
    await domainObject(workspace.id, d);
    const at = new Date("2026-11-26T12:00:00Z");
    const report = await run({ dryRun: false, now: at });
    expect(report.dryRun).toBe(false);
    for (const n of [s, d]) {
      expect(await claim(n, workspace.id)).toMatchObject({
        status: "grandfathered",
        verifiedAt: at,
        verifiedVia: null,
        verifiedValue: null,
        lastError: null,
      });
    }
    expect(
      mine(report.grandfathered, [s, d])
        .map(x => x.domain)
        .sort()
    ).toEqual([d, s].sort());
  });

  it("is a dry run by default: it reports what it would do and writes nothing", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    await stream(workspace.id, [n]);
    const report = await run();
    expect(report.dryRun).toBe(true);
    expect(mine(report.grandfathered, [n])).toEqual([{ domain: n, workspaceId: workspace.id, was: "none" }]);
    expect(await claim(n)).toBeNull();
  });

  it("is idempotent: a second run changes nothing and reports the name as already grandfathered", async () => {
    const { workspace } = await seedWorkspace();
    const n = name();
    await stream(workspace.id, [n]);
    await run({ dryRun: false });
    const first = await claim(n, workspace.id);
    const again = await run({ dryRun: false, now: new Date("2027-01-01T00:00:00Z") });
    expect(mine(again.grandfathered, [n])).toEqual([]);
    expect(mine(again.alreadyGrandfathered, [n])).toEqual([{ domain: n, workspaceId: workspace.id }]);
    expect(await claim(n, workspace.id)).toEqual(first);
  });

  it("turns a pending claim of observe mode into a grandfathered one and leaves a verified claim exactly as it is", async () => {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const pending = name("pending");
    const proven = name("proven");
    await stream(a.workspace.id, [pending]);
    await stream(b.workspace.id, [proven]);
    await prisma().domainClaim.create({
      data: { workspaceId: a.workspace.id, domain: pending, lastError: "the DNS lookup timed out" },
    });
    const verifiedAt = new Date("2026-11-20T00:00:00Z");
    await prisma().domainClaim.create({
      data: {
        workspaceId: b.workspace.id,
        domain: proven,
        status: "verified",
        verifiedAt,
        verifiedVia: proven,
        verifiedValue: "jitsu-domain-verification=abc",
      },
    });
    const report = await run({ dryRun: false });
    expect(await claim(pending, a.workspace.id)).toMatchObject({ status: "grandfathered", lastError: null });
    expect(mine(report.grandfathered, [pending])).toEqual([
      { domain: pending, workspaceId: a.workspace.id, was: "pending" },
    ]);
    expect(await claim(proven, b.workspace.id)).toMatchObject({
      status: "verified",
      verifiedAt,
      verifiedVia: proven,
      verifiedValue: "jitsu-domain-verification=abc",
    });
    expect(mine(report.alreadyVerified, [proven])).toEqual([{ domain: proven, workspaceId: b.workspace.id }]);
  });

  it("lists a name claimed by two workspaces as a conflict and grandfathers neither", async () => {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const n = name("both");
    await stream(a.workspace.id, [n]);
    await stream(b.workspace.id, [n]);
    const report = await run({ dryRun: false });
    expect(mine(report.conflicts, [n])).toEqual([
      { domain: n, workspaceIds: [a.workspace.id, b.workspace.id].sort(), heldBy: null },
    ]);
    expect(await claimsOf(n)).toEqual([]);
  });

  it("does not grandfather a second workspace on a name another workspace already holds; the holder stays and the other is a conflict", async () => {
    const holder = await seedWorkspace();
    const other = await seedWorkspace();
    const n = name("held");
    await stream(holder.workspace.id, [n]);
    await stream(other.workspace.id, [n]);
    await prisma().domainClaim.create({
      data: {
        workspaceId: holder.workspace.id,
        domain: n,
        status: "verified",
        verifiedAt: new Date(),
        verifiedVia: n,
        verifiedValue: "v",
      },
    });
    const report = await run({ dryRun: false });
    expect(mine(report.conflicts, [n])).toEqual([
      { domain: n, workspaceIds: [other.workspace.id], heldBy: holder.workspace.id },
    ]);
    const rows = await claimsOf(n);
    expect(rows.map(r => [r.workspaceId, r.status])).toEqual([[holder.workspace.id, "verified"]]);
  });

  it("ignores deleted objects and deleted workspaces", async () => {
    const live = await seedWorkspace();
    const gone = await seedWorkspace();
    await prisma().workspace.update({ where: { id: gone.workspace.id }, data: { deleted: true } });
    const deletedObject = name("delobj");
    const deletedWorkspace = name("delws");
    await stream(live.workspace.id, [deletedObject], { deleted: true });
    await stream(gone.workspace.id, [deletedWorkspace]);
    const report = await run({ dryRun: false });
    expect(mine(report.grandfathered, [deletedObject, deletedWorkspace])).toEqual([]);
    expect(await claim(deletedObject)).toBeNull();
    expect(await claim(deletedWorkspace)).toBeNull();
  });

  it("normalises case and a trailing dot, so one name is one claim", async () => {
    const { workspace } = await seedWorkspace();
    const n = name("case");
    await stream(workspace.id, [n.toUpperCase() + "."]);
    await domainObject(workspace.id, n);
    await run({ dryRun: false });
    // exactly one row for the workspace, under the normalised name (not a second one under "NAME.")
    expect((await prisma().domainClaim.findMany({ where: { workspaceId: workspace.id } })).map(r => r.domain)).toEqual([
      n,
    ]);
  });

  it("skips wildcards and names that cannot be proven, and says why", async () => {
    const { workspace } = await seedWorkspace();
    const wildcard = `*.${name("wild")}`;
    const single = `single${randomId(6).toLowerCase()}`;
    await stream(workspace.id, [wildcard, single]);
    const report = await run({ dryRun: false });
    expect(mine(report.skipped, [wildcard, single]).sort((x, y) => x.domain.localeCompare(y.domain))).toEqual(
      [
        { domain: wildcard, workspaceId: workspace.id, reason: "not a name that can be verified" },
        { domain: single, workspaceId: workspace.id, reason: "not a name that can be verified" },
      ].sort((x, y) => x.domain.localeCompare(y.domain))
    );
    expect(await claim(wildcard)).toBeNull();
    expect(await claim(single)).toBeNull();
  });

  it("grandfathers a parent and a child held by two workspaces (they are proven separately) and only reports the overlap", async () => {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const parent = name("parent");
    const child = `track.${parent}`;
    await stream(a.workspace.id, [parent]);
    await stream(b.workspace.id, [child]);
    const report = await run({ dryRun: false });
    expect((await claim(parent, a.workspace.id))?.status).toBe("grandfathered");
    expect((await claim(child, b.workspace.id))?.status).toBe("grandfathered");
    expect(report.overlaps.filter(o => o.parent.domain === parent)).toEqual([
      {
        parent: { domain: parent, workspaceId: a.workspace.id },
        child: { domain: child, workspaceId: b.workspace.id },
      },
    ]);
  });

  it("does not report a parent and a child of the same workspace as an overlap", async () => {
    const { workspace } = await seedWorkspace();
    const parent = name("same");
    await stream(workspace.id, [parent, `track.${parent}`]);
    const report = await run({ dryRun: false });
    expect(report.overlaps.filter(o => o.parent.domain === parent)).toEqual([]);
  });

  it("keeps going when another workspace is recorded as the owner between the check and the write, and reports that name as raced", async () => {
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const raced = name("raced");
    const fine = name("fine");
    await stream(a.workspace.id, [raced]);
    await stream(b.workspace.id, [fine]);
    // the backfill no longer upserts (an upsert overwrites a row that became verified in the meantime): a name with no row is
    // created with createMany, and that is the call where the unique index of another owner shows up
    // each claim is written in its own transaction (with the record that a claim has been served), so the call is made on the client of the transaction
    const realTransaction = prisma().$transaction.bind(prisma());
    vi.spyOn(prisma(), "$transaction").mockImplementation(((fn: any, ...rest: any[]) =>
      (realTransaction as any)((tx: any) => {
        const claims = new Proxy(tx.domainClaim, {
          get(target, key) {
            if (key === "createMany") {
              return (args: any) => {
                if (args.data[0].domain === raced) {
                  return Promise.reject(Object.assign(new Error("unique violation"), { code: "P2002" }));
                }
                return target.createMany(args);
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return fn(
          new Proxy(tx, {
            get(target, key) {
              if (key === "domainClaim") return claims;
              const value = Reflect.get(target, key, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          })
        );
      }, ...rest)) as any);
    const report = await run({ dryRun: false });
    expect(mine(report.raced, [raced])).toEqual([{ domain: raced, workspaceId: a.workspace.id }]);
    expect((await claim(fine, b.workspace.id))?.status).toBe("grandfathered");
    expect(await claim(raced)).toBeNull();
  });

  it("does not count the claim of a deleted workspace as a holder: the live workspace is grandfathered and the old row is released", async () => {
    const gone = await seedWorkspace();
    const live = await seedWorkspace();
    const n = name("reused");
    await prisma().domainClaim.create({
      data: { workspaceId: gone.workspace.id, domain: n, status: "grandfathered", verifiedAt: new Date() },
    });
    await prisma().workspace.update({ where: { id: gone.workspace.id }, data: { deleted: true } });
    await stream(live.workspace.id, [n]);
    const report = await run({ dryRun: false });
    expect(mine(report.conflicts, [n])).toEqual([]);
    expect(mine(report.grandfathered, [n])).toEqual([{ domain: n, workspaceId: live.workspace.id, was: "none" }]);
    expect((await claimsOf(n)).map(r => [r.workspaceId, r.status])).toEqual([[live.workspace.id, "grandfathered"]]);
  });

  // The backfill reads the claims once and writes later. A proof recorded in between (an editor pressing Verify) must survive:
  // turning that row into a grandfathered one would erase the proof (where it matched, and the exact value).
  it("keeps a proof that was recorded between its read and its write", async () => {
    const a = await seedWorkspace();
    const n = name("verifiedlate");
    await stream(a.workspace.id, [n]);
    await prisma().domainClaim.create({ data: { workspaceId: a.workspace.id, domain: n } }); // pending, as observe mode leaves it
    const real = prisma().domainClaim.findMany.bind(prisma().domainClaim);
    vi.spyOn(prisma().domainClaim, "findMany").mockImplementation((async (args: any) => {
      const rows = await real(args);
      // the editor's Verify lands after the backfill has read the claims
      await prisma().domainClaim.update({
        where: { workspaceId_domain: { workspaceId: a.workspace.id, domain: n } },
        data: { status: "verified", verifiedAt: new Date(), verifiedVia: n, verifiedValue: "the-proof" },
      });
      return rows;
    }) as any);
    await run({ dryRun: false });
    vi.restoreAllMocks();
    const row = await claim(n, a.workspace.id);
    expect(row).toMatchObject({ status: "verified", verifiedVia: n, verifiedValue: "the-proof" });
  });

  // skipDuplicates turns a unique-index conflict into a zero-row insert. The report has to say what is the case, not that the
  // workspace is covered.
  it("reports raced, not already grandfathered, when another workspace became the verified owner after the backfill read", async () => {
    await prisma().$executeRawUnsafe(readFileSync(path.join(__dirname, "../../prisma/domain-claim.sql"), "utf8"));
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    const n = name("lostrace");
    await stream(a.workspace.id, [n]);
    const real = prisma().domainClaim.findMany.bind(prisma().domainClaim);
    vi.spyOn(prisma().domainClaim, "findMany").mockImplementation((async (args: any) => {
      const rows = await real(args);
      await prisma().domainClaim.create({
        data: {
          workspaceId: b.workspace.id,
          domain: n,
          status: "verified",
          verifiedAt: new Date(),
          verifiedValue: "v",
        },
      });
      return rows;
    }) as any);
    const report = await run({ dryRun: false });
    vi.restoreAllMocks();
    expect(mine(report.raced, [n])).toEqual([{ domain: n, workspaceId: a.workspace.id }]);
    expect(mine(report.alreadyGrandfathered, [n])).toEqual([]);
  });

  it("grandfathers a name whose pending row appears between its update and its insert, instead of reporting it covered", async () => {
    const a = await seedWorkspace();
    const n = name("latepending");
    await stream(a.workspace.id, [n]);
    const real = prisma().domainClaim.updateMany.bind(prisma().domainClaim);
    let recorded = false;
    vi.spyOn(prisma().domainClaim, "updateMany").mockImplementation((async (args: any) => {
      const result = await real(args);
      if (!recorded) {
        recorded = true;
        // an editor saves the stream: observe mode records the pending claim right after the backfill's update found no row
        await prisma().domainClaim.create({ data: { workspaceId: a.workspace.id, domain: n } });
      }
      return result;
    }) as any);
    const report = await run({ dryRun: false });
    vi.restoreAllMocks();
    expect((await claim(n, a.workspace.id))?.status).toBe("grandfathered");
    expect(mine(report.alreadyGrandfathered, [n])).toEqual([]);
    expect(mine(report.grandfathered, [n])).toEqual([{ domain: n, workspaceId: a.workspace.id, was: "none" }]);
  });

  // candidateNames leaves out the name itself when its challenge host would be too long, so the parents are not at index 1 any more
  it("still reports the overlap of a name too long for its own record and its parent", async () => {
    const parentName = [
      "p".repeat(60),
      "q".repeat(60),
      "r".repeat(40),
      `x${randomId(6).toLowerCase()}`,
      "example",
      "com",
    ].join(".");
    const child = `${"c".repeat(60)}.${parentName}`;
    expect(child.length).toBeGreaterThanOrEqual(237);
    expect(child.length).toBeLessThanOrEqual(253);
    expect(parentName.length + 17).toBeLessThanOrEqual(253);
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    await stream(a.workspace.id, [parentName]);
    await stream(b.workspace.id, [child]);
    const report = await run({ dryRun: true });
    expect(report.overlaps.filter(o => o.parent.domain === parentName && o.child.domain === child)).toEqual([
      {
        parent: { domain: parentName, workspaceId: a.workspace.id },
        child: { domain: child, workspaceId: b.workspace.id },
      },
    ]);
  });

  it("counts: how many claims, names and workspaces it saw", async () => {
    const { workspace } = await seedWorkspace();
    const n1 = name();
    const n2 = name();
    await stream(workspace.id, [n1, n2]);
    await domainObject(workspace.id, n1);
    const report = await run();
    // at least this test's data: 3 claims (n1 twice), 2 names, 1 workspace
    expect(report.counts.claims).toBeGreaterThanOrEqual(3);
    expect(report.counts.names).toBeGreaterThanOrEqual(2);
    expect(report.counts.workspaces).toBeGreaterThanOrEqual(1);
  });
});
