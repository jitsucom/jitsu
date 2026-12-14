import type { PrismaClient } from "@prisma/client";
import { ApiError } from "../shared/errors";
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
  const existing = await prisma.domainClaim.findUnique({ where });
  const before = (existing?.status ?? "none") as ClaimChange["before"];

  if (action === "remove") {
    if (existing?.status === "verified" || existing?.status === "grandfathered") {
      await prisma.domainClaim.update({
        where,
        data: {
          status: "pending",
          verifiedAt: null,
          verifiedVia: null,
          verifiedValue: null,
          lastError: "the claim was removed by an administrator",
        },
      });
      return { action, workspaceId, domain, before, after: "pending" };
    }
    return { action, workspaceId, domain, before, after: existing ? "pending" : "none" };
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
  try {
    await prisma.$transaction(async tx => {
      await tx.domainClaim.upsert({ where, create: { workspaceId, domain, ...granted }, update: granted });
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
