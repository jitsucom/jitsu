import { z } from "zod";
import { createRoute, verifyAdmin } from "../../../lib/api";
import { db } from "../../../lib/server/db";
import { getServerLog } from "../../../lib/server/log";
import { backfillGrandfathered } from "../../../lib/server/domain-backfill";

const log = getServerLog("domain-claims-backfill");

const Claim = z.object({ domain: z.string(), workspaceId: z.string() });

// JITSU-304 phase 1: records every claim that exists today as `grandfathered`, so that enforcement does not cut off live customers.
// A dry run (nothing written, the same report) unless the body says `{"dryRun": false}`. Platform admins only. Run it again right
// before enforcement is switched on.
export default createRoute()
  .POST({
    auth: true,
    body: z.object({ dryRun: z.boolean().optional() }).optional(),
    result: z.object({
      dryRun: z.boolean(),
      counts: z.object({ claims: z.number(), names: z.number(), workspaces: z.number() }),
      grandfathered: z.array(Claim.extend({ was: z.enum(["none", "pending"]) })),
      alreadyGrandfathered: z.array(Claim),
      alreadyVerified: z.array(Claim),
      conflicts: z.array(
        z.object({ domain: z.string(), workspaceIds: z.array(z.string()), heldBy: z.string().nullable() })
      ),
      overlaps: z.array(z.object({ parent: Claim, child: Claim })),
      skipped: z.array(Claim.extend({ reason: z.string() })),
      raced: z.array(Claim),
    }),
  })
  .handler(async ({ user, body }) => {
    await verifyAdmin(user);
    const report = await backfillGrandfathered(db.prisma(), { dryRun: body?.dryRun ?? true });
    // counts only: the names and workspaces are in the response, not in the log
    log
      .atInfo()
      .log(
        `domain claims backfill by ${user.internalId}: dryRun=${report.dryRun} grandfathered=${report.grandfathered.length} ` +
          `conflicts=${report.conflicts.length} skipped=${report.skipped.length} raced=${report.raced.length}`
      );
    return report;
  })
  .toNextApiHandler();
