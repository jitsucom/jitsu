import type { PrismaClient } from "@prisma/client";
import { candidateNames, deletedWorkspaces, markClaimsServed, normalizeName } from "./domain-verification";

/**
 * JITSU-304 phase 1: grandfather every claim that exists today.
 *
 * Before enforcement can be switched on, each name that a live workspace already uses must be recorded as `grandfathered`, or its
 * traffic would stop at the moment of the switch. This reads the live claims (stream `domains` and `domain` objects of workspaces
 * that are not deleted) and writes one `grandfathered` row per name. It decides nothing about who OWNS a name: where two workspaces
 * claim the same name, or a different workspace already holds it as verified or grandfathered, nobody is grandfathered and the name
 * is listed, to be settled by the people involved (design section 4, "conflicts are listed, not resolved").
 *
 * Safe to run repeatedly. Run it again right before enforcement is switched on: a claim written after the first run is only
 * `pending` and would otherwise be withheld at that moment. Rollback: `delete from "DomainClaim" where status = 'grandfathered'`.
 */

type Claim = { domain: string; workspaceId: string };

export type BackfillReport = {
  dryRun: boolean;
  counts: { claims: number; names: number; workspaces: number };
  /** Rows written (or, in a dry run, that would be written). `was` is the state before: no row or a pending one. */
  grandfathered: Array<Claim & { was: "none" | "pending" }>;
  alreadyGrandfathered: Claim[];
  alreadyVerified: Claim[];
  /** Exact-name conflicts: the workspaces that were NOT grandfathered, and the workspace that already holds the name, if any. */
  conflicts: Array<{ domain: string; workspaceIds: string[]; heldBy: string | null }>;
  /** A name and a name under it claimed by different workspaces. Informational: each is proven separately under enforcement. */
  overlaps: Array<{ parent: Claim; child: Claim }>;
  skipped: Array<Claim & { reason: string }>;
  /** Another workspace was recorded as the owner between the check and the write; nothing was written for these. */
  raced: Claim[];
};

const byClaim = (a: Claim, b: Claim) => a.domain.localeCompare(b.domain) || a.workspaceId.localeCompare(b.workspaceId);

function namesOf(type: string, config: unknown): string[] {
  const c = (config ?? {}) as { domains?: unknown; name?: unknown };
  if (type === "stream") {
    return Array.isArray(c.domains) ? c.domains.filter((d): d is string => typeof d === "string") : [];
  }
  return typeof c.name === "string" ? [c.name] : [];
}

export async function backfillGrandfathered(
  prisma: PrismaClient,
  opts: { dryRun?: boolean; now?: Date } = {}
): Promise<BackfillReport> {
  const dryRun = opts.dryRun ?? true;
  const now = opts.now ?? new Date();

  const objects = await prisma.configurationObject.findMany({
    where: { deleted: false, type: { in: ["stream", "domain"] }, workspace: { deleted: false } },
    select: { workspaceId: true, type: true, config: true },
  });
  // name -> the workspaces that use it
  const claimants = new Map<string, Set<string>>();
  const skipped = new Map<string, Claim & { reason: string }>();
  let claimCount = 0;
  const workspaces = new Set<string>();
  for (const o of objects) {
    for (const raw of namesOf(o.type, o.config)) {
      claimCount++;
      workspaces.add(o.workspaceId);
      const domain = normalizeName(raw);
      if (candidateNames(domain).length === 0) {
        skipped.set(`${o.workspaceId}|${domain}`, {
          domain,
          workspaceId: o.workspaceId,
          reason: "not a name that can be verified",
        });
        continue;
      }
      if (!claimants.has(domain)) {
        claimants.set(domain, new Set());
      }
      claimants.get(domain)!.add(o.workspaceId);
    }
  }

  const allExisting = await prisma.domainClaim.findMany({ where: { domain: { in: [...claimants.keys()] } } });
  // the rows of deleted workspaces hold nothing: they are left out of what follows, and removed before anything is written
  const gone = await deletedWorkspaces(
    prisma,
    allExisting.map(r => r.workspaceId)
  );
  const existing = allExisting.filter(r => !gone.has(r.workspaceId));
  const rowOf = new Map(existing.map(r => [`${r.workspaceId}|${r.domain}`, r]));
  const holderOf = new Map<string, string>();
  for (const r of existing) {
    if ((r.status === "verified" || r.status === "grandfathered") && !holderOf.has(r.domain)) {
      holderOf.set(r.domain, r.workspaceId);
    }
  }

  const report: BackfillReport = {
    dryRun,
    counts: { claims: claimCount, names: 0, workspaces: workspaces.size },
    grandfathered: [],
    alreadyGrandfathered: [],
    alreadyVerified: [],
    conflicts: [],
    overlaps: [],
    skipped: [...skipped.values()].sort(byClaim),
    raced: [],
  };
  const allNames = new Set<string>([...claimants.keys(), ...[...skipped.values()].map(s => s.domain)]);
  report.counts.names = allNames.size;

  const toWrite: Array<Claim & { was: "none" | "pending" }> = [];
  for (const [domain, ws] of claimants) {
    const holder = holderOf.get(domain);
    const idsLeft: string[] = [];
    for (const workspaceId of ws) {
      const row = rowOf.get(`${workspaceId}|${domain}`);
      if (row?.status === "grandfathered") {
        report.alreadyGrandfathered.push({ domain, workspaceId });
      } else if (row?.status === "verified") {
        report.alreadyVerified.push({ domain, workspaceId });
      } else {
        idsLeft.push(workspaceId);
      }
    }
    if (idsLeft.length === 0) {
      continue;
    }
    // someone else holds the name, or several workspaces want it and nobody holds it yet: nobody is blessed
    if ((holder && !idsLeft.every(id => id === holder)) || idsLeft.length > 1) {
      report.conflicts.push({
        domain,
        workspaceIds: idsLeft.filter(id => id !== holder).sort(),
        heldBy: holder ?? null,
      });
      continue;
    }
    const workspaceId = idsLeft[0];
    toWrite.push({ domain, workspaceId, was: rowOf.get(`${workspaceId}|${domain}`) ? "pending" : "none" });
  }

  // a name and a name under it, claimed by different workspaces
  for (const [child, childWs] of claimants) {
    // every name that proves a parent: the candidates other than the name itself (which may not be among them when it is too long)
    for (const parent of candidateNames(child).filter(c => c !== child)) {
      const parentWs = claimants.get(parent);
      if (!parentWs) {
        continue;
      }
      for (const pw of parentWs) {
        for (const cw of childWs) {
          if (pw !== cw) {
            report.overlaps.push({
              parent: { domain: parent, workspaceId: pw },
              child: { domain: child, workspaceId: cw },
            });
          }
        }
      }
    }
  }

  if (!dryRun && gone.size > 0) {
    await prisma.domainClaim.deleteMany({
      where: { domain: { in: [...claimants.keys()] }, workspaceId: { in: [...gone] } },
    });
  }
  type Outcome = "written" | "alreadyVerified" | "alreadyGrandfathered" | "raced";
  // One claim, with the record that a claim has been served when it is the first one this run serves. Both are committed together (the caller runs this in a
  // transaction), so that a run that stops after its first claim cannot leave a served claim without the record.
  const promote = async (
    client: Pick<PrismaClient, "domainClaim" | "globalProps">,
    w: Claim,
    withRecord: boolean
  ): Promise<Outcome> => {
    // The claims were read a moment ago. Only a row that is still `pending` is turned into a grandfathered one, and a name with
    // no row gets one without touching a row that appeared since: a proof recorded in between (an editor pressing Verify) is
    // kept, with where it matched and the value.
    const turned = await client.domainClaim.updateMany({
      where: { workspaceId: w.workspaceId, domain: w.domain, status: "pending" },
      data: { status: "grandfathered", verifiedAt: now, verifiedVia: null, verifiedValue: null, lastError: null },
    });
    let written = turned.count > 0;
    if (!written) {
      const created = await client.domainClaim.createMany({
        data: [{ workspaceId: w.workspaceId, domain: w.domain, status: "grandfathered", verifiedAt: now }],
        skipDuplicates: true,
      });
      written = created.count > 0;
    }
    if (!written) {
      // The insert wrote nothing: a row exists now, or another workspace owns the name (skipDuplicates also swallows the unique
      // index of the one-owner rule). Say what is the case instead of that the workspace is covered.
      const where = { workspaceId_domain: { workspaceId: w.workspaceId, domain: w.domain } };
      let row = await client.domainClaim.findUnique({ where });
      if (row?.status === "pending") {
        // a pending claim was recorded between the update and the insert (an editor saved the stream)
        const again = await client.domainClaim.updateMany({
          where: { workspaceId: w.workspaceId, domain: w.domain, status: "pending" },
          data: { status: "grandfathered", verifiedAt: now, verifiedVia: null, verifiedValue: null, lastError: null },
        });
        written = again.count > 0;
        if (!written) {
          row = await client.domainClaim.findUnique({ where });
        }
      }
      if (!written) {
        if (row?.status === "verified") return "alreadyVerified";
        if (row?.status === "grandfathered") return "alreadyGrandfathered";
        // no usable row of ours and nothing was written: another workspace became the owner after the check above
        return "raced";
      }
    }
    if (withRecord) {
      await markClaimsServed(client, now);
    }
    return "written";
  };
  // true once a claim of this run is committed together with the record, so that the next ones do not look for it again
  let recorded = false;
  for (const w of toWrite) {
    if (dryRun) {
      report.grandfathered.push(w);
      continue;
    }
    try {
      const outcome = await prisma.$transaction(tx => promote(tx, w, !recorded));
      if (outcome === "written") {
        recorded = true;
        report.grandfathered.push(w);
      } else if (outcome === "alreadyVerified") {
        report.alreadyVerified.push({ domain: w.domain, workspaceId: w.workspaceId });
      } else if (outcome === "alreadyGrandfathered") {
        report.alreadyGrandfathered.push({ domain: w.domain, workspaceId: w.workspaceId });
      } else {
        report.raced.push({ domain: w.domain, workspaceId: w.workspaceId });
      }
    } catch (e: any) {
      // the partial unique index (prisma/domain-claim.sql): another workspace became the owner after the check above. The claim and the record of
      // its transaction are rolled back together, so the next claim of this run carries the record again.
      if (e?.code !== "P2002") {
        throw e;
      }
      report.raced.push({ domain: w.domain, workspaceId: w.workspaceId });
    }
  }

  report.grandfathered.sort(byClaim);
  report.alreadyGrandfathered.sort(byClaim);
  report.alreadyVerified.sort(byClaim);
  report.conflicts.sort((a, b) => a.domain.localeCompare(b.domain));
  report.overlaps.sort((a, b) => byClaim(a.parent, b.parent) || byClaim(a.child, b.child));
  report.raced.sort(byClaim);
  if (!dryRun) {
    // A claim that is served now (written by this run or by an earlier one) leaves the record that one has been served: from then on an empty set of
    // served claims means that every claim was revoked, not that nothing was filled. A backfill that served nothing (every name is a conflict, or
    // no name is configured) leaves none, so that enforce does not withhold the names of an installation that has not got one proven.
    const served = await prisma.domainClaim.findFirst({
      where: { status: { in: ["verified", "grandfathered"] } },
      select: { id: true },
    });
    if (served) {
      await markClaimsServed(prisma, now);
    }
  }
  return report;
}
