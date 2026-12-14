import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { changeClaim } from "../../lib/server/domain-claim-admin";
import { challengeValue, verifyClaim, type TxtResolver } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: an administrator's grant is a grandfathered claim, which another workspace cannot take over. A verification that finishes after the
// grant must not turn it back into a verified claim, whose proof can lapse and which can then be taken over.
afterEach(() => vi.unstubAllEnvs());

const KEY = "grant-race-key";
const prisma = () => deps().prisma;
const name = (label: string) => `${label}-${randomId(8).toLowerCase()}.example.com`;

describe("verifyClaim and an administrator's grant that lands while the DNS is being checked", () => {
  it("keeps the grant: the claim stays grandfathered", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
    const n = name("race");
    const { workspace } = await seedWorkspace();
    await prisma().configurationObject.create({
      data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    // the grant is made by an administrator while the lookup is under way: it commits before the lookup answers
    let granted = false;
    const resolver: TxtResolver = async () => {
      if (!granted) {
        granted = true;
        await changeClaim(prisma(), "grant", workspace.id, n);
      }
      return [[challengeValue(KEY, workspace.id, n)]];
    };
    const result = await verifyClaim(prisma(), workspace.id, n, { resolver, keys: [KEY] });
    expect(granted).toBe(true);
    expect(result.outcome).toBe("verified");
    const row = await prisma().domainClaim.findUnique({
      where: { workspaceId_domain: { workspaceId: workspace.id, domain: n } },
    });
    expect(row?.status).toBe("grandfathered");
  });
});

describe("verifyClaim and a pending claim that a configuration save records while the claim is being written", () => {
  it("verifies that claim too: it is not left pending behind a result of verified", async () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "observe");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", KEY);
    const n = name("appears");
    const { workspace } = await seedWorkspace();
    await prisma().configurationObject.create({
      data: { workspaceId: workspace.id, type: "stream", config: { name: "site", domains: [n] } },
    });
    // The first update finds no row to turn into a verified one. A save of the stream records the pending claim at that moment, from another
    // connection, and the lookup that follows then finds it: the write must still verify it.
    let recorded = false;
    const withSaveInBetween = (client: any): any =>
      new Proxy(client, {
        get(target, key) {
          if (key === "$transaction") {
            return (fn: any, ...rest: any[]) => target.$transaction((tx: any) => fn(withSaveInBetween(tx)), ...rest);
          }
          if (key === "domainClaim") {
            return new Proxy(target.domainClaim, {
              get(claims, method) {
                if (method === "updateMany") {
                  return async (args: any) => {
                    const result = await claims.updateMany(args);
                    if (!recorded && result.count === 0) {
                      recorded = true;
                      await prisma().domainClaim.create({ data: { workspaceId: workspace.id, domain: n } });
                    }
                    return result;
                  };
                }
                const value = Reflect.get(claims, method, claims);
                return typeof value === "function" ? value.bind(claims) : value;
              },
            });
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const resolver: TxtResolver = async () => [[challengeValue(KEY, workspace.id, n)]];
    const result = await verifyClaim(withSaveInBetween(prisma()), workspace.id, n, { resolver, keys: [KEY] });
    expect(recorded).toBe(true);
    expect(result.outcome).toBe("verified");
    const row = await prisma().domainClaim.findUnique({
      where: { workspaceId_domain: { workspaceId: workspace.id, domain: n } },
    });
    // a result of verified with the claim still pending is what would let the record of a served claim disable the rollout guard for nothing
    expect(row?.status).toBe("verified");
  });
});
