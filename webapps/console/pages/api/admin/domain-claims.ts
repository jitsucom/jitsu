import { z } from "zod";
import { createRoute, verifyAdmin } from "../../../lib/api";
import { db } from "../../../lib/server/db";
import { changeClaim } from "../../../lib/server/domain-claim-admin";
import { domainClaimAuditLog } from "../../../lib/server/audit-log";

// JITSU-304 phase 2: the support path for domain claims. Platform admins only. `grant` serves a name for a workspace without a DNS proof (recorded as
// grandfathered, so it is not re-checked and cannot be taken over), `remove` deletes a claim. A reason is required and goes into the audit entry.
export default createRoute()
  .POST({
    auth: true,
    body: z.object({
      action: z.enum(["grant", "remove"]),
      workspaceId: z.string().min(1),
      domain: z.string().min(1),
      reason: z.string().trim().min(3).max(500),
    }),
    result: z.object({
      action: z.enum(["grant", "remove"]),
      workspaceId: z.string(),
      domain: z.string(),
      before: z.enum(["none", "pending", "verified", "grandfathered"]),
      after: z.enum(["none", "pending", "grandfathered"]),
    }),
  })
  .handler(async ({ req, user, body }) => {
    await verifyAdmin(user);
    const change = await changeClaim(db.prisma(), body.action, body.workspaceId, body.domain);
    await domainClaimAuditLog(user, change, body.reason, req);
    return change;
  })
  .toNextApiHandler();
