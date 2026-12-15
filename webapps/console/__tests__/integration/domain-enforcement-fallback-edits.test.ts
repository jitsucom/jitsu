import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { writeClaimingDomains } from "../../lib/server/custom-domains";

// JITSU-304 phase 2: while the rollout guard is on (DOMAIN_VERIFICATION=enforce, and no claim has ever been served), the export publishes the names as they are
// stored and nothing but the conflict check keeps two workspaces off one name. An edit that leaves a name alone is skipped by that check only when
// enforcement is really in force (review of 15 Dec 2026). This file has its own database: the claim table starts empty, so the fallback tests come first and
// the control, which adds a served claim, last.
vi.mock("../../lib/server/custom-domains", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/custom-domains")>()),
  customDomainCnames: ["cname.jitsu.test"],
  checkOrAddToIngress: async () => ({ status: "ok" }),
}));
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "fallback-key");
};
const save = (w: Awaited<ReturnType<typeof seedWorkspace>>, domains: string[]) =>
  svc().create(w.user, w.workspace.id, "stream", { name: `site-${id()}`, domains }, { generateId: true });

const servedClaims = () => prisma().domainClaim.count({ where: { status: { in: ["verified", "grandfathered"] } } });

/** Two workspaces that list one name, the older one in a mixed-case spelling: what a backfill leaves behind as a conflict. */
async function legacyConflict() {
  const n = `legacy-${id()}.example.com`;
  const other = await seedWorkspace();
  await save(other, [n]);
  const mine = await seedWorkspace();
  const stream = await save(mine, [`own-${id()}.example.com`]);
  const stored = await prisma().configurationObject.findUniqueOrThrow({ where: { id: stream.id } });
  await prisma().configurationObject.update({
    where: { id: stream.id },
    data: { config: { ...(stored.config as object), domains: [n.replace("legacy", "Legacy")] } },
  });
  return { n, mine, other, stream };
}

describe("an edit that leaves a name alone, while the rollout guard is on", () => {
  it("is still checked against the other workspaces: a rename of a stream that lists a conflicting name is refused", async () => {
    expect(await servedClaims()).toBe(0); // the fallback: nothing served, pending claims do not count
    enforce();
    const { mine, stream } = await legacyConflict();
    await expect(svc().update(mine.user, mine.workspace.id, "stream", stream.id, { name: "renamed" })).rejects.toThrow(
      /already in use/
    );
    const stored = (await prisma().configurationObject.findUniqueOrThrow({ where: { id: stream.id } })).config as any;
    expect(stored.name, "nothing was saved").not.toBe("renamed");
    expect(stored.domains[0], "the spelling was not rewritten").toMatch(/^Legacy-/);
  });

  it("is checked under the lock, whatever the snapshot the edit was validated with listed", async () => {
    expect(await servedClaims()).toBe(0); // the fallback: nothing served, pending claims do not count
    enforce();
    const n = `lock-${id()}.example.com`;
    const other = await seedWorkspace();
    await save(other, [n]);
    const mine = await seedWorkspace();
    // the edit was validated when the name was on its stream, and then the name was removed and the other workspace saved it
    await expect(
      writeClaimingDomains(prisma(), mine.workspace as any, "stream", { domains: [n] }, async () => "written", {
        existing: { domains: [n] },
      })
    ).rejects.toThrow(/already in use/);
  });
});

describe("the same edit once enforcement is in force", () => {
  it("is not checked again for the names it leaves alone (control)", async () => {
    // one served claim anywhere ends the fallback
    const holder = await seedWorkspace();
    await prisma().domainClaim.create({
      data: {
        workspaceId: holder.workspace.id,
        domain: `served-${id()}.example.com`,
        status: "verified",
        verifiedAt: new Date(),
      },
    });
    enforce();
    const { mine, stream } = await legacyConflict();
    await expect(
      svc().update(mine.user, mine.workspace.id, "stream", stream.id, { name: "renamed" })
    ).resolves.toBeUndefined();
    const n = `lock2-${id()}.example.com`;
    await expect(
      writeClaimingDomains(prisma(), mine.workspace as any, "stream", { domains: [n] }, async () => "written", {
        existing: { domains: [n] },
      })
    ).resolves.toBe("written");
  });
});
