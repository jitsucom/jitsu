import type { PrismaClient } from "@prisma/client";
import { ApiError } from "../shared/errors";
import { checkDomain } from "./custom-domains";
import { candidateNames, deletedWorkspaces, markClaimsServed, normalizeName } from "./domain-verification";

/**
 * JITSU-304 phase 2: what a platform admin can do with a claim, for a customer who lost DNS access or a holder that has to go.
 *
 * `grant` records the name for a workspace WITHOUT a DNS proof, as `grandfathered`: it is served, it has no stored proof to re-check, and so
 * another workspace cannot take it over by proving it. `remove` stops the name being served for that workspace: a verified or grandfathered claim is
 * DEMOTED to pending (an update, so the export that ingest caches changes; deleting a row cannot move the newest update time forward). A pending claim
 * serves nothing and is left as it is, and NOT deleted: a retry before ingest has polled would otherwise delete the very row that carried the newest update
 * time, and the export would answer 304 against the cache that still routes the name to the revoked workspace. Both say what the claim was before, for
 * the audit entry the route writes.
 */
export type ClaimAction = "grant" | "remove";
export type ClaimChange = {
  action: ClaimAction;
  workspaceId: string;
  domain: string;
  before: "none" | "pending" | "verified" | "grandfathered";
  after: "none" | "pending" | "grandfathered";
};

type Statuses = ClaimChange["before"];

/**
 * The status of the claim as it is stored now, read with a row lock that is kept until the transaction ends. The audit entry says what the action changed, so
 * the state it reports has to be the one the write replaces: a verification that commits between a plain read and the write would otherwise be recorded as the
 * state before (or, for a removal, would leave the claim served because the read had seen it as pending).
 */
async function lockedStatus(
  tx: Pick<PrismaClient, "$queryRaw">,
  workspaceId: string,
  domain: string
): Promise<Statuses> {
  const rows = await tx.$queryRaw<{ status: string }[]>`
    select status from newjitsu."DomainClaim"
    where "workspaceId" = ${workspaceId} and domain = ${domain}
    for update
  `;
  return (rows[0]?.status ?? "none") as Statuses;
}

export async function changeClaim(
  prisma: PrismaClient,
  action: ClaimAction,
  workspaceId: string,
  rawDomain: string,
  now = new Date()
): Promise<ClaimChange> {
  const domain = normalizeName(rawDomain);
  if (candidateNames(domain).length === 0) {
    throw new ApiError(`${rawDomain} is not a name that can be verified (no wildcard, no single label)`, {
      status: 400,
    });
  }
  const workspace = await prisma.workspace.findFirst({
    where: { id: workspaceId },
    select: { id: true, deleted: true },
  });
  if (!workspace || workspace.deleted) {
    throw new ApiError(`Workspace ${workspaceId} not found`, { status: 404 });
  }
  const where = { workspaceId_domain: { workspaceId, domain } };

  if (action === "remove") {
    // a name that is stored can be removed whatever it looks like; only a grant has to be a name that can be used
    return prisma.$transaction(async tx => {
      const before = await lockedStatus(tx, workspaceId, domain);
      if (before === "verified" || before === "grandfathered") {
        await tx.domainClaim.update({
          where,
          data: {
            status: "pending",
            verifiedAt: null,
            verifiedVia: null,
            verifiedValue: null,
            lastError: "the claim was removed by an administrator",
          },
        });
        return { action, workspaceId, domain, before, after: "pending" } as ClaimChange;
      }
      return { action, workspaceId, domain, before, after: before === "none" ? "none" : "pending" } as ClaimChange;
    });
  }

  // the validation of the configuration and verification APIs: candidateNames only checks the shape and the length, and a grant of a name that cannot be used would
  // also write the record that a claim has been served, which ends the rollout fallback for every other name
  if (!checkDomain(domain)) {
    throw new ApiError(`${rawDomain} is not a valid domain name`, { status: 400 });
  }

  const holders = await prisma.domainClaim.findMany({
    where: { domain, workspaceId: { not: workspaceId }, status: { in: ["verified", "grandfathered"] } },
    select: { workspaceId: true },
  });
  const gone = await deletedWorkspaces(
    prisma,
    holders.map(h => h.workspaceId)
  );
  const holder = holders.find(h => !gone.has(h.workspaceId));
  if (holder) {
    throw new ApiError(`${domain} is held by workspace ${holder.workspaceId}: remove that claim first`, {
      status: 409,
    });
  }
  // a deleted holder's row would make the one-owner index refuse the new one
  if (gone.size > 0) {
    await prisma.domainClaim.deleteMany({ where: { domain, workspaceId: { in: [...gone] } } });
  }
  const granted = { status: "grandfathered", verifiedAt: now, verifiedVia: null, verifiedValue: null, lastError: null };
  let before: Statuses = "none";
  try {
    await prisma.$transaction(async tx => {
      // Insert first: only an insert that created the row may say that there was none. A row that is not there has nothing to lock, so a read of it first could be
      // followed by a first verification that commits before the write (and the grant would replace a verified claim and audit none). If the insert is skipped the
      // row exists, and is read under its lock before it is changed.
      const inserted = await tx.domainClaim.createMany({
        data: [{ workspaceId, domain, ...granted }],
        skipDuplicates: true,
      });
      if (inserted.count === 1) {
        before = "none";
      } else {
        before = await lockedStatus(tx, workspaceId, domain);
        if (before === "none") {
          // skipped, and still no row of this workspace: another workspace's claim on the name stopped the insert (the one-owner index)
          throw Object.assign(new Error("another workspace holds the name"), { code: "P2002" });
        }
        await tx.domainClaim.update({ where, data: granted });
      }
      await markClaimsServed(tx, now);
    });
  } catch (e: any) {
    if (e?.code === "P2002") {
      throw new ApiError(`${domain} was claimed by another workspace in the meantime`, { status: 409 });
    }
    throw e;
  }
  return { action, workspaceId, domain, before, after: "grandfathered" };
}
