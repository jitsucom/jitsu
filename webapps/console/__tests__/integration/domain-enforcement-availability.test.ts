import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { isDomainAvailable } from "../../lib/server/custom-domains";

// JITSU-304 phase 2: under DOMAIN_VERIFICATION=enforce a name conflicts only with the SAME name held (verified or grandfathered) by another live
// workspace. A pending claim holds nothing, and a parent and a child held by different workspaces do not conflict because each is proven on its
// own. While the mode is off or observe the old rule (the same name or anything under or over it, in the stored objects) stays as it is.
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "availability-key");
};
const stream = (workspaceId: string, domains: string[]) =>
  prisma().configurationObject.create({
    data: { workspaceId, type: "stream", config: { name: "site", domains } },
  });
const hold = (workspaceId: string, domain: string, status = "verified") =>
  prisma().domainClaim.create({
    data: { workspaceId, domain, status, verifiedAt: status === "pending" ? null : new Date() },
  });
const workspaceOf = async (workspaceId: string) =>
  await prisma().workspace.findFirstOrThrow({ where: { id: workspaceId } });
const available = async (workspaceId: string, domain: string) =>
  isDomainAvailable(domain, (await workspaceOf(workspaceId)) as any);

describe("isDomainAvailable under enforce", () => {
  it("a verified or grandfathered claim of another workspace on the same name blocks it, and names the holder", async () => {
    enforce();
    for (const status of ["verified", "grandfathered"]) {
      const n = `${status}-${id()}.example.com`;
      const [a, b] = [await seedWorkspace(), await seedWorkspace()];
      await stream(b.workspace.id, [n]);
      await hold(b.workspace.id, n, status);
      // the answer also says what kind of claim holds the name: a verified one can lapse and be taken over, a grandfathered one cannot
      expect(await available(a.workspace.id, n)).toEqual({
        available: false,
        usedInWorkspace: b.workspace.id,
        claimStatus: status,
      });
    }
  });

  it("a pending claim holds nothing: the real owner can take the name even while a squatter has a stream with it", async () => {
    enforce();
    const n = `squat-${id()}.example.com`;
    const [owner, squatter] = [await seedWorkspace(), await seedWorkspace()];
    await stream(squatter.workspace.id, [n]);
    await hold(squatter.workspace.id, n, "pending");
    expect(await available(owner.workspace.id, n)).toEqual({ available: true });
  });

  it("a parent and a child held by different workspaces do not conflict, each is proven on its own", async () => {
    enforce();
    const parent = `zone-${id()}.example.com`;
    const child = `track.${parent}`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await stream(b.workspace.id, [parent]);
    await hold(b.workspace.id, parent);
    expect(await available(a.workspace.id, child)).toEqual({ available: true });
    // and the other way round
    const other = `solo-${id()}.example.com`;
    await stream(a.workspace.id, [`x.${other}`]);
    await hold(a.workspace.id, `x.${other}`);
    expect(await available(b.workspace.id, other)).toEqual({ available: true });
  });

  it("the workspace's own claim, a sibling workspace's claim and a deleted workspace's claim do not block it", async () => {
    enforce();
    const [mine, sibling, gone, other] = [
      await seedWorkspace(),
      await seedWorkspace(),
      await seedWorkspace(),
      await seedWorkspace(),
    ];
    const own = `own-${id()}.example.com`;
    await hold(mine.workspace.id, own);
    expect(await available(mine.workspace.id, own)).toEqual({ available: true });

    const sib = `sib-${id()}.example.com`;
    await hold(sibling.workspace.id, sib);
    await prisma().workspace.update({
      where: { id: other.workspace.id },
      data: { featuresEnabled: [`sibling=${sibling.workspace.id}`] },
    });
    expect(await available(other.workspace.id, sib)).toEqual({ available: true });

    const old = `old-${id()}.example.com`;
    await hold(gone.workspace.id, old);
    await prisma().workspace.update({ where: { id: gone.workspace.id }, data: { deleted: true } });
    expect(await available(mine.workspace.id, old)).toEqual({ available: true });
  });

  it("a wildcard name keeps the old rule: wildcards are not proven in this version", async () => {
    enforce();
    const zone = `wild-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await stream(b.workspace.id, [`x.${zone}`]);
    expect(await available(a.workspace.id, `*.${zone}`)).toMatchObject({
      available: false,
      usedInWorkspace: b.workspace.id,
    });
  });
});

describe("isDomainAvailable while the mode is not enforce", () => {
  // The old rule: a name conflicts with the same name, or with a name UNDER it, in the stored objects of another workspace. A pending claim and the
  // claim table play no part in it.
  it("keeps the old rule, whatever the claims say: the same name, or a name under it, held by another workspace conflicts", async () => {
    const zone = `old-${id()}.example.com`;
    const [a, b] = [await seedWorkspace(), await seedWorkspace()];
    await stream(b.workspace.id, [`x.${zone}`]);
    await hold(b.workspace.id, `x.${zone}`, "pending");
    expect(await available(a.workspace.id, zone)).toMatchObject({ available: false, usedInWorkspace: b.workspace.id });
    expect(await available(a.workspace.id, `x.${zone}`)).toMatchObject({
      available: false,
      usedInWorkspace: b.workspace.id,
    });
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "availability-key");
    expect(await available(a.workspace.id, zone)).toMatchObject({ available: false, usedInWorkspace: b.workspace.id });
    expect(await available(a.workspace.id, `x.${zone}`)).toMatchObject({
      available: false,
      usedInWorkspace: b.workspace.id,
    });
  });
});
