import { beforeEach, describe, expect, it } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { backfillGrandfathered } from "../../lib/server/domain-backfill";
import { claimsEverServed, SERVED_MARKER } from "../../lib/server/domain-verification";
import { withFailingRecord } from "./support/failing-record";

// JITSU-304 phase 2: the backfill commits a claim and the record that a claim has been served together. A backfill that stops after its first claim must
// not leave a served claim without the record. This file has its own database; every test starts from no claim and no record that one was served, and seeds its
// own streams, so that each one passes alone and in any order (the backfill also covers the streams that the other tests left, so a test asserts on its own names).
const prisma = () => deps().prisma;
const name = (label: string) => `${label}-${randomId(8).toLowerCase()}.example.com`;
async function streamWith(domain: string) {
  const { workspace } = await seedWorkspace();
  await prisma().configurationObject.create({
    data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [domain] } },
  });
  return workspace;
}

describe("backfillGrandfathered and the record that a claim was served", () => {
  beforeEach(async () => {
    await prisma().domainClaim.deleteMany({});
    await prisma().globalProps.deleteMany({ where: { name: SERVED_MARKER } });
    expect(await claimsEverServed(prisma()), "no claim was served at the start").toBe(false);
  });

  it("does not leave a grandfathered claim behind when the record cannot be written", async () => {
    await streamWith(name("one"));
    await streamWith(name("two"));
    await expect(backfillGrandfathered(withFailingRecord(prisma()), { dryRun: false })).rejects.toThrow(
      "the record could not be written"
    );
    expect(await prisma().domainClaim.count({ where: { status: { in: ["verified", "grandfathered"] } } })).toBe(0);
    expect(await claimsEverServed(prisma())).toBe(false);
  });

  it("writes the record with the first claim and keeps it when the backfill is run again", async () => {
    const [one, two] = [name("own-one"), name("own-two")];
    await streamWith(one);
    await streamWith(two);
    const report = await backfillGrandfathered(prisma(), { dryRun: false });
    expect(report.grandfathered.map(g => g.domain)).toEqual(expect.arrayContaining([one, two]));
    expect(await claimsEverServed(prisma())).toBe(true);
    const again = await backfillGrandfathered(prisma(), { dryRun: false });
    expect(again.grandfathered).toEqual([]);
    expect(await prisma().globalProps.count({ where: { name: "domainClaimsServed" } })).toBe(1);
  });
});
