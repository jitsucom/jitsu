import { z } from "zod";
import { createRoute, verifyAccessWithRole } from "../../../lib/api";
import { db } from "../../../lib/server/db";
import { ApiError } from "../../../lib/shared/errors";
import { checkDomain } from "../../../lib/server/custom-domains";
import {
  allowVerifyAttempt,
  normalizeName,
  verificationActive,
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
  .handler(async ({ user, query: { workspaceId: idOrSlug }, body }) => {
    // recording a result is a change to the workspace, like provisioning an ingress entry: membership alone is not enough
    await verifyAccessWithRole(user, idOrSlug, "editEntities");
    if (!verificationActive()) {
      throw new ApiError("Domain verification is not enabled", { status: 404 });
    }
    // The route is reachable by a workspace's slug as well as its id. The access check resolves a slug for its own use only: the
    // proof, the claim and the rate limit are kept under the id, which is what the editor, the backfill and the export read.
    const workspace = await db.prisma().workspace.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      select: { id: true },
    });
    if (!workspace) {
      throw new ApiError(`Workspace ${idOrSlug} not found`, { status: 404 });
    }
    const workspaceId = workspace.id;
    const domain = normalizeName(body.domain);
    if (!checkDomain(domain)) {
      throw new ApiError(`Domain ${domain} is not a valid domain name`, { status: 400 });
    }
    if (!allowVerifyAttempt(workspaceId)) {
      throw new ApiError("Too many verification attempts, try again in a minute", { status: 429 });
    }
    const result = await verifyClaim(db.prisma(), workspaceId, domain);
    return { ...result, verification: await verificationInfo(db.prisma(), workspaceId, domain) };
  })
  .toNextApiHandler();
