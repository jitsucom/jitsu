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

// An edit that starts while the guard is on keeps every name in its list. If an administrator's first grant ends the fallback before the write commits, the
// locked check already uses the rules of enforcement and must not refuse a name that the edit leaves alone (review of 15 Dec 2026). The guard only ever moves
// from the fallback to in force, so deciding again inside the transaction is enough.
describe("an edit that starts in the fallback and ends in force", () => {
  async function ownStream() {
    const n = `flip-${id()}.example.com`;
    const mine = await seedWorkspace();
    const stream = await save(mine, [n]);
    return { n, mine, stream };
  }
  /** The first served claim of the database, granted by an administrator just before the transaction of the write starts. */
  function grantJustBeforeTheWrite(domain: string, to: string) {
    const original = prisma().$transaction.bind(prisma());
    return vi.spyOn(prisma(), "$transaction").mockImplementationOnce(((...args: any[]) =>
      prisma()
        .domainClaim.create({ data: { workspaceId: to, domain, status: "grandfathered", verifiedAt: new Date() } })
        .then(() => (original as any)(...args))) as any);
  }

  it("saves a rename that leaves its name alone", async () => {
    expect(await servedClaims()).toBe(0);
    enforce();
    const { n, mine, stream } = await ownStream();
    const other = await seedWorkspace();
    const spy = grantJustBeforeTheWrite(n, other.workspace.id);
    await expect(
      svc().update(mine.user, mine.workspace.id, "stream", stream.id, { name: "renamed" })
    ).resolves.toBeUndefined();
    spy.mockRestore();
    expect(await servedClaims(), "the grant did happen in between").toBe(1);
    expect(
      ((await prisma().configurationObject.findUniqueOrThrow({ where: { id: stream.id } })).config as any).name
    ).toBe("renamed");
  });

  it("still refuses a name that the edit attaches and the grant went to another workspace", async () => {
    expect(await servedClaims()).toBeGreaterThanOrEqual(0);
    enforce();
    const { mine, stream, n } = await ownStream();
    const other = await seedWorkspace();
    const attached = `attached-${id()}.example.com`;
    const spy = grantJustBeforeTheWrite(attached, other.workspace.id);
    await expect(
      svc().update(mine.user, mine.workspace.id, "stream", stream.id, { domains: [n, attached] })
    ).rejects.toThrow(/already in use/);
    spy.mockRestore();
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
