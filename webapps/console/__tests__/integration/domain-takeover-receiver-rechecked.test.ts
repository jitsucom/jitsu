import { waitUntilBlocked } from "./support/lock-wait";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { challengeValue, verifyClaim, type TxtResolver } from "../../lib/server/domain-verification";

// JITSU-304 phase 2: the workspace that RECEIVES a name is looked at again when the takeover commits (review of 15 Dec 2026). The route checks that the name is saved
// before it does two DNS lookups, and a deleted workspace keeps its objects, so neither check is worth anything at the moment the holder is demoted: a name that was
// removed during the lookups, or a workspace that is deleted, must not take a name from a live holder.
vi.mock("../../lib/server/data-domains", () => ({
  dataDomains: new Set(["data.jitsu.test"]),
  mainDataDomain: "data.jitsu.test",
}));
afterEach(() => vi.unstubAllEnvs());

const KEY = "takeover-receiver-key";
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

// a verified holder, and a taker that has the name saved and proves it while the holder's record is gone from DNS
async function holderAndTaker(label: string) {
  enforce();
  const n = name(label);
  const holder = await workspaceWith(n);
  const taker = await workspaceWith(n);
  const holderDns = hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, holder.id, n)] });
  expect((await verifyClaim(prisma(), holder.id, n, { resolver: holderDns, keys: [KEY] })).outcome).toBe("verified");
  const takerDns = hosting({ [`_jitsu-challenge.${n}`]: [challengeValue(KEY, taker.id, n)] });
  return { n, holder, taker, takerDns };
}

describe("a takeover through the verify route (takeover: true)", () => {
  it("control: a live workspace that has the name saved takes it over from a holder whose proof is gone", async () => {
    const { n, holder, taker, takerDns } = await holderAndTaker("control");
    const result = await verifyClaim(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY], takeover: true });
    expect(result.outcome).toBe("verified");
    expect((await claimOf(holder.id, n))?.status).toBe("pending");
    expect((await claimOf(taker.id, n))?.status).toBe("verified");
  });

  it("a name that the receiving workspace removed during the DNS lookups is not taken from the holder", async () => {
    const { n, holder, taker } = await holderAndTaker("removed");
    let removed = false;
    const resolver: TxtResolver = async () => {
      if (!removed) {
        removed = true;
        // the editor removes the stream while the lookups are under way
        await prisma().configurationObject.updateMany({
          where: { workspaceId: taker.id, type: "stream" },
          data: { deleted: true },
        });
      }
      return [[challengeValue(KEY, taker.id, n)]];
    };
    const result = await verifyClaim(prisma(), taker.id, n, { resolver, keys: [KEY], takeover: true });
    expect(removed).toBe(true);
    expect(result.outcome).toBe("held_by_other_workspace");
    expect((await claimOf(holder.id, n))?.status, "the holder keeps the name").toBe("verified");
    expect((await claimOf(taker.id, n))?.status ?? "none", "the taker was not recorded as verified").not.toBe(
      "verified"
    );
  });

  it("a deleted receiving workspace does not take a name from a live holder", async () => {
    const { n, holder, taker, takerDns } = await holderAndTaker("deleted");
    // a deleted workspace keeps its objects, so its stream still lists the name and an editor still passes the checks of the route
    await prisma().workspace.update({ where: { id: taker.id }, data: { deleted: true } });
    const result = await verifyClaim(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY], takeover: true });
    expect(result.outcome).toBe("held_by_other_workspace");
    expect((await claimOf(holder.id, n))?.status, "the live holder keeps the name").toBe("verified");
    expect((await claimOf(taker.id, n))?.status ?? "none").not.toBe("verified");
  });

  // The check that the name is still saved is a read, and a delete of the last stream that lists it can commit between that read and the demotion of the
  // holder (review of 15 Dec 2026). A second connection holds an uncommitted delete while the verification runs; it commits a little later.
  it("a stream that is being deleted at the same time cannot be the last reference of a name that was taken from the holder", async () => {
    const { n, holder, taker, takerDns } = await holderAndTaker("racing");
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let deleted!: () => void;
    const deletedInTransaction = new Promise<void>(resolve => (deleted = resolve));
    const deleter = prisma().$transaction(async tx => {
      await tx.configurationObject.updateMany({
        where: { workspaceId: taker.id, type: "stream" },
        data: { deleted: true },
      });
      deleted();
      await gate; // not committed yet: the verification cannot see the delete
    });
    await deletedInTransaction;
    const verifying = verifyClaim(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY], takeover: true });
    const blocked = await waitUntilBlocked(prisma());
    release();
    await deleter;
    const result = await verifying;
    expect(blocked, "the verification waited on the lock").toBe(true);
    expect(result.outcome).toBe("held_by_other_workspace");
    expect((await claimOf(holder.id, n))?.status, "the holder keeps the name").toBe("verified");
    expect((await claimOf(taker.id, n))?.status ?? "none").not.toBe("verified");
  });

  // The check that the receiving workspace is live is a read too: a workspace deleted at the same time must not receive the name. A second connection holds an
  // uncommitted delete of the workspace while the verification runs (review of 15 Dec 2026).
  it("a workspace that is being deleted at the same time does not receive the name", async () => {
    const { n, holder, taker, takerDns } = await holderAndTaker("racingws");
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let deleted!: () => void;
    const deletedInTransaction = new Promise<void>(resolve => (deleted = resolve));
    const deleter = prisma().$transaction(async tx => {
      await tx.workspace.update({ where: { id: taker.id }, data: { deleted: true } });
      deleted();
      await gate;
    });
    await deletedInTransaction;
    const verifying = verifyClaim(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY], takeover: true });
    const blocked = await waitUntilBlocked(prisma());
    release();
    await deleter;
    const result = await verifying;
    expect(blocked, "the verification waited on the lock").toBe(true);
    expect(result.outcome).toBe("held_by_other_workspace");
    expect((await claimOf(holder.id, n))?.status, "the holder keeps the name").toBe("verified");
    expect((await claimOf(taker.id, n))?.status ?? "none").not.toBe("verified");
  });

  it("a name that is only in an open form (takeover: false) never takes a name over, as before", async () => {
    const { n, holder, taker, takerDns } = await holderAndTaker("openform");
    const result = await verifyClaim(prisma(), taker.id, n, { resolver: takerDns, keys: [KEY], takeover: false });
    expect(result.outcome).toBe("held_by_other_workspace");
    expect((await claimOf(holder.id, n))?.status).toBe("verified");
  });
});
