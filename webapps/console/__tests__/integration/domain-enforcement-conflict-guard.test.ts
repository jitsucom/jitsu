import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { isDomainAvailable } from "../../lib/server/custom-domains";

// JITSU-304 phase 2: while the circuit breaker has enforce behave as observe (no claim is served and none ever was), the export serves every name that a
// stream lists, so a second workspace must not be able to save a name that another workspace already uses. The conflict rule of observe applies then.
// This file has its own database: the first test needs a claim table in which nothing was ever served.
afterEach(() => vi.unstubAllEnvs());

const id = () => randomId(8).toLowerCase();
const prisma = () => deps().prisma;
const enforce = () => {
  vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
  vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "conflict-guard-key");
};
const stream = (workspaceId: string, domains: string[]) =>
  prisma().configurationObject.create({
    data: { workspaceId, type: "stream", config: { name: "site", domains } },
  });
const workspaceOf = async (workspaceId: string) =>
  await prisma().workspace.findFirstOrThrow({ where: { id: workspaceId } });
const available = async (workspaceId: string, domain: string) =>
  isDomainAvailable(domain, (await workspaceOf(workspaceId)) as any);

describe("isDomainAvailable while enforce behaves as observe", () => {
  it("keeps the old conflict rule: a name that another workspace's stream already lists is not available", async () => {
    enforce();
    const n = `legacy-${id()}.example.com`;
    const [owner, other] = [await seedWorkspace(), await seedWorkspace()];
    await stream(owner.workspace.id, [n]);
    // no claim exists: nothing is served and nothing ever was, so the export still serves every listed name, this one for the owner
    expect(await available(other.workspace.id, n)).toMatchObject({
      available: false,
      usedInWorkspace: owner.workspace.id,
    });
  });

  it("applies the enforce rule once a claim has been served: a name without a held claim is available", async () => {
    enforce();
    const n = `plain-${id()}.example.com`;
    const held = `held-${id()}.example.com`;
    const [owner, other, holder] = [await seedWorkspace(), await seedWorkspace(), await seedWorkspace()];
    await stream(owner.workspace.id, [n]);
    await prisma().domainClaim.create({
      data: { workspaceId: holder.workspace.id, domain: held, status: "verified", verifiedAt: new Date() },
    });
    // a claim is served now, so only a held claim blocks a name, and this name has none
    expect(await available(other.workspace.id, n)).toEqual({ available: true });
  });
});
