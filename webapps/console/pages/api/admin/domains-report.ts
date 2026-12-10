/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument --
 * Pre-existing implicit-`any` debt, exempted when the unsafe-any gate was
 * introduced for pages/api/admin (JITSU-158 action item 3). Fix the `any`
 * flows in this file, then remove this header - do not add new ones. */
import { createRoute, verifyAdmin } from "../../../lib/api";
import { db } from "../../../lib/server/db";
import { isDomainCnameValid } from "../../../lib/server/custom-domains";
import { normalizeName, verificationActive } from "../../../lib/server/domain-verification";

export default createRoute()
  .GET({
    auth: true,
    streaming: true,
  })
  .handler(async ({ res, user }) => {
    await verifyAdmin(user);

    const domains = await db.pgPool().query(`
        select
            s.id,
            s.config ->> 'name' as "streamName",
            s."updatedAt" as "updatedAt",
            s.config,
            w.id as "workspaceId",
            (s.deleted or w.deleted) as "deleted"
        from newjitsu."ConfigurationObject" s
             join newjitsu."Workspace" w on w.id = s."workspaceId"
        where s.type = 'stream'
          and s.config ->> 'domains' <> '[]'
    `);

    // JITSU-304: where the proof of ownership of each name stands. Read only while the mode is not off, so a console that runs before the table exists
    // keeps this report working.
    const claims = new Map<string, { status: string; verifiedVia: string | null }>();
    if (verificationActive()) {
      for (const c of await db
        .prisma()
        .domainClaim.findMany({ select: { workspaceId: true, domain: true, status: true, verifiedVia: true } })) {
        claims.set(`${c.workspaceId}|${c.domain}`, c);
      }
    }
    const result: any[] = [];
    const cache: { [key: string]: boolean } = {};
    res.writeHead(200, {
      "Content-Type": "application/json",
    });
    res.write("[");
    let hasPrev: boolean = false;
    for (const row of domains.rows) {
      for (const domain of row.config.domains) {
        const validCname = cache[domain] ?? (cache[domain] = await isDomainCnameValid(domain));
        const resRow = {
          configured: validCname,
          domain,
          lastValidated: row.updatedAt,
          misconfigurationReason: validCname ? null : "invalid_cname",
          sourceId: row.id,
          workspaceId: row.workspaceId,
          deleted: row.deleted,
          ...(verificationActive()
            ? {
                ownership: claims.get(`${row.workspaceId}|${normalizeName(domain)}`)?.status ?? "none",
                verifiedVia: claims.get(`${row.workspaceId}|${normalizeName(domain)}`)?.verifiedVia ?? null,
              }
            : {}),
        };
        res.write(`${hasPrev ? "," : ""}${JSON.stringify(resRow)}\n`);
        hasPrev = true;
      }
    }
    res.write("]");
    res.end();
  })
  .toNextApiHandler();
export const config = {
  maxDuration: 120, //2 mins, mostly becasue of workspace-stat call
};
