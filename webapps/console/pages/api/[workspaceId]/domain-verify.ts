import { z } from "zod";
import { createRoute, verifyAccessWithRole } from "../../../lib/api";
import { db } from "../../../lib/server/db";
import { authClientIp } from "../../../lib/server/rate-limit/auth";
import { ApiError } from "../../../lib/shared/errors";
import { checkDomain } from "../../../lib/server/custom-domains";
import { provisionTakenOver } from "../../../lib/server/config-objects-service";
import {
  allowVerifyAttempt,
  normalizeName,
  verificationActive,
  verificationEnforced,
  isSavedName,
  verificationInfo,
  verifyClaim,
} from "../../../lib/server/domain-verification";
import { DomainVerificationInfo } from "../../../lib/shared/domain-check-response";

// JITSU-304: looks for the TXT record that proves the workspace controls the domain, and records what it found.
// Phase 0 (DOMAIN_VERIFICATION=observe): nothing is withheld or enforced, the result is only shown in the editor.
export default createRoute()
  .POST({
    auth: true,
    query: z.object({ workspaceId: z.string() }),
    body: z.object({ domain: z.string() }),
    result: z.object({
      outcome: z.enum(["verified", "not_found", "held_by_other_workspace", "error", "unsupported"]),
      error: z.string().optional(),
      verification: DomainVerificationInfo.optional(),
    }),
  })
  .handler(async ({ req, user, query: { workspaceId: idOrSlug }, body }) => {
    // The route is reachable by a workspace's slug as well as its id. The workspace is resolved ONCE, and its id is what the
    // permission check, the rate limit, the proof and the claim all use: the proof is kept under the id (what the editor, the
    // backfill and the export read), and a slug that moves to another workspace in between cannot move the write with it.
    const found = await db.prisma().workspace.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      select: { id: true, deleted: true },
    });
    const workspaceId = found?.id ?? idOrSlug;
    // recording a result is a change to the workspace, like provisioning an ingress entry: membership alone is not enough.
    // An unknown workspace is refused here the same way as one the caller is not a member of.
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    // a deleted workspace keeps its access records and objects: it is answered as an unknown one, and never gets to take a name over
    if (!found || found.deleted) {
      throw new ApiError(`Workspace ${idOrSlug} not found`, { status: 404 });
    }
    if (!verificationActive()) {
      throw new ApiError("Domain verification is not enabled", { status: 404 });
    }
    const domain = normalizeName(body.domain);
    if (!checkDomain(domain)) {
      throw new ApiError(`Domain ${domain} is not a valid domain name`, { status: 400 });
    }
    // the address of the connection (or a valid X-Real-IP, which the ingress sets), as the login limits take it: never a caller-chosen X-Forwarded-For
    if (!allowVerifyAttempt(workspaceId, Date.now(), authClientIp(req))) {
      throw new ApiError("Too many verification attempts, try again in a minute", { status: 429 });
    }
    // a name that is only in an open form is verified (the proof is recorded) but never taken over from a holder: the save does that, in its own transaction
    const saved = await isSavedName(db.prisma(), workspaceId, domain);
    const result = await verifyClaim(db.prisma(), workspaceId, domain, { takeover: saved });
    // Under enforce the save of a new name made no ingress entry for it (its claim was pending). Once the name is proven nothing else makes one for a client of the
    // API: the editor follows Verify with domain-check, a script does not. Like after a takeover this is bounded and best effort, and domain-check stays the way
    // to retry. A name that is not saved has nothing to serve yet.
    // `saved` was read before the DNS lookup, so it is read again: an editor may have removed the last reference during it.
    if (
      result.outcome === "verified" &&
      saved &&
      verificationEnforced() &&
      (await isSavedName(db.prisma(), workspaceId, domain))
    ) {
      await provisionTakenOver(db.prisma(), workspaceId, [domain]);
    }
    return { ...result, verification: await verificationInfo(db.prisma(), workspaceId, domain) };
  })
  .toNextApiHandler();
