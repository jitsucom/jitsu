import { createRoute } from "../../../lib/api";
import { db } from "../../../lib/server/db";
import { ApiError } from "../../../lib/shared/errors";
import { dataDomains } from "../../../lib/server/data-domains";
import { z } from "zod";
import { getLog } from "juava";
import { enforceWouldServeNothing, isNameServed, verificationEnforced } from "../../../lib/server/domain-verification";

const log = getLog("caddy-domains");
//For Caddy to allow issuing certificates for a domain, it must be present in the domains array of a stream object.
//or it must be a subdomain of the data domain
export default createRoute()
  .GET({
    auth: false,
    query: z.object({
      domain: z.string(),
      token: z.string(),
    }),
  })
  .handler(async ({ query: { token, domain }, res }) => {
    if (!dataDomains) {
      throw new ApiError(`Domain ${domain} not found. Data domains configuration is absent`, { status: 404 });
    }
    if (!token) {
      throw new ApiError("Unauthorized", { status: 401 });
    }
    if (domain.match(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/)) {
      res.status(404);
      return;
    }
    log.atInfo().log(`Validating domain ${domain}`);

    const streamId = [...dataDomains]
      .map(dataDomain => {
        if (domain?.toLowerCase().endsWith("." + dataDomain)) {
          return domain.substring(0, domain.length - dataDomain.length - 1);
        } else {
          return undefined;
        }
      })
      .find(Boolean);

    if (streamId) {
      log.atInfo().log(`Stream ${streamId} extracted from ${domain}`);
      const stream = await db.prisma().configurationObject.findFirst({
        where: {
          type: "stream",
          deleted: false,
          id: streamId,
        },
      });
      if (stream) {
        return { ok: true, details: `Stream ${streamId} found` };
      } else {
        log.atWarn().log(`Stream ${streamId} extracted from ${domain} not found`);
        throw new ApiError(`Slug ${streamId} for ${domain} not found`, { status: 404 });
      }
    } else {
      log.atInfo().log(`Stream not found for ${domain}. Searching by custom domain`);
      let streams = await db.prisma().configurationObject.findMany({
        where: {
          type: "stream",
          deleted: false,
          config: {
            path: ["domains"],
            array_contains: [domain],
          },
        },
      });
      // JITSU-304 phase 2: under enforce a certificate is issued only for a name that a workspace listing it has proven (or had grandfathered);
      // for any other it answers as if the name were not there
      // (an empty claim table, with the backfill not run, withholds nothing: see enforceWouldServeNothing)
      // The answer comes from the same facts as the export (see isNameServed): the exact JSON match above misses a workspace domain and an older spelling.
      let served = false;
      if (verificationEnforced() && !(await enforceWouldServeNothing(db.prisma()))) {
        served = await isNameServed(db.prisma(), domain);
        streams = [];
      }
      if (served) {
        return { ok: true, details: "Domain served by a workspace that has proven it" };
      }
      if (!streams || streams.length === 0) {
        log.atWarn().log(`Custom domain ${domain} not found`);
        throw new ApiError(`Domain ${domain} not found`, { status: 404 });
      } else {
        log
          .atWarn()
          .log(`Found ${streams.length} streams for custom domain ${domain}: ${streams.map(s => s.id).join(", ")}`);
        return { ok: true, details: `${streams.length} streams found` };
      }
    }
  })
  .toNextApiHandler();
