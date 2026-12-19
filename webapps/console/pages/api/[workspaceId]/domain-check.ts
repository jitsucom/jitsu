import { getServerLog } from "../../../lib/server/log";

import { z } from "zod";
import {
  customDomainCnames,
  isDomainAvailable,
  checkOrAddToIngress,
  checkDomain,
} from "../../../lib/server/custom-domains";
import { DomainCheckResponse } from "../../../lib/shared/domain-check-response";
import { createRoute, verifyAccess, verifyAccessWithRole } from "../../../lib/api";
import { assertCustomDomainsEntitlement, domainsOf } from "../../../lib/server/plan-gate";
import { db } from "../../../lib/server/db";
import { requireDefined } from "juava";
import {
  isServedClaim,
  normalizeName,
  verificationEnforced,
  verificationInfo,
} from "../../../lib/server/domain-verification";

const log = getServerLog("custom-domains");

export default createRoute()
  .GET({
    auth: true,
    // A new domain is provisioned at the ingress, so a link on another site must not be able to trigger it. Not
    // `mutates`: the editor re-checks configured domains on mount, which must keep working during maintenance.
    rejectCrossSite: true,
    query: z.object({
      workspaceId: z.string(),
      domain: z.string(),
    }),
    result: DomainCheckResponse,
  })
  .handler(async ({ user, req, query: { workspaceId, domain } }) => {
    if (!customDomainCnames || customDomainCnames.length == 0) {
      throw new Error(`CUSTOM_DOMAIN_CNAMES is not set`);
    }
    await verifyAccess(user, workspaceId);
    // JITSU-304: where the proof of ownership of the domain stands, added to every answer. Nothing is added while
    // DOMAIN_VERIFICATION is off, so the response of a deployment without it does not change.
    const done = async (response: DomainCheckResponse): Promise<DomainCheckResponse> => {
      const name = normalizeName(domain);
      const verification = checkDomain(name) ? await verificationInfo(db.prisma(), workspaceId, name) : undefined;
      return verification ? { ...response, verification } : response;
    };
    const workspace = requireDefined(
      await db.prisma().workspace.findFirst({ where: { id: workspaceId } }),
      `Workspace ${workspaceId} not found`
    );
    let domainToCheck = domain.trim().toLowerCase();
    if (!checkDomain(domainToCheck)) {
      log.atWarn().log(`Domain '${domainToCheck}' is not a valid domain name`);
      return done({ ok: false, reason: "invalid_domain_name" });
    }

    const domainAvailability = await isDomainAvailable(domainToCheck, workspace);
    if (!domainAvailability.available) {
      log
        .atWarn()
        .log(
          `Domain '${domainToCheck}' can't be added to workspace ${workspace.id}. It is used by ${domainAvailability.usedInWorkspace}`
        );
      return done({
        ok: false,
        reason: "used_by_other_workspace",
        ...(domainAvailability.claimStatus ? { transferable: domainAvailability.claimStatus === "verified" } : {}),
      });
    }
    // under enforce the ingress manager gets the name that was proven, never a wildcard that covers it: a wildcard would create a DNS authorization
    if (!domainToCheck.startsWith("*") && !verificationEnforced()) {
      const wildcardDomains = await getWildcardDomains(workspace.id);
      for (const wildcardDomain of wildcardDomains) {
        if (
          domainToCheck.endsWith(wildcardDomain.toLowerCase().replace("*", "")) &&
          domainToCheck !== wildcardDomain.toLowerCase()
        ) {
          domainToCheck = wildcardDomain.trim().toLowerCase();
          break;
        }
      }
    }

    // JITSU-228. checkOrAddToIngress provisions — it creates the certificate-map
    // entry, and ingress-manager keeps it while the CNAME stays valid. This
    // route reaches it behind verifyAccess alone, without going through
    // ConfigObjectsService, so gating only the config write would leave the
    // side effect reachable by any member of a Free workspace.
    //
    // Gated on the delta, like the write gates, not on the plan alone. A domain
    // already attached to this workspace stays checkable: the editor calls this
    // endpoint on mount and on "Re-check" for every configured domain, so a
    // flat denial would render a grandfathered workspace's working domain as an
    // error — contradicting the guarantee that nothing already configured is
    // taken away.
    const configured = await db.prisma().configurationObject.findMany({
      where: { workspaceId, deleted: false, type: { in: ["stream", "domain"] } },
    });
    const alreadyAttached = configured.some(o => domainsOf(o.type, o.config as any).includes(domainToCheck));
    if (!alreadyAttached) {
      // Checking an existing domain is a read operation used to render and
      // re-check grandfathered configurations. Provisioning a new ingress
      // entry is an entity mutation, so membership alone is insufficient.
      await verifyAccessWithRole(user, workspaceId, "editEntities");
      await assertCustomDomainsEntitlement(user, workspace, req, [domainToCheck]);
    }

    // JITSU-304 phase 2. Under enforce nothing is provisioned for a name this workspace has not proven (or had grandfathered): no certificate, and
    // for a wildcard no DNS authorization (the ingress manager creates it before it looks at DNS). The name asked about is judged, not the
    // wildcard it may be covered by; wildcards are not proven in this version.
    if (verificationEnforced()) {
      const asked = normalizeName(domain);
      if (asked.startsWith("*") || !(await isServedClaim(db.prisma(), workspaceId, asked))) {
        log
          .atInfo()
          .log(`Domain '${asked}' of workspace ${workspaceId} is not verified: nothing is provisioned for it`);
        return done({ ok: false, reason: "requires_verification" });
      }
    }

    try {
      const ingressStatus = await checkOrAddToIngress(domainToCheck);
      log.atInfo().log(`Ingress status for ${domainToCheck}: ${JSON.stringify(ingressStatus)}`);
      if (!ingressStatus) {
        log.atWarn().log(`Incorrect ingress status ${domainToCheck} is not valid`);
        return done({ ok: false, reason: "internal_error" });
      }
      if (ingressStatus.status === "ok") {
        return done({ ok: true });
      } else if (ingressStatus.status === "pending_ssl") {
        return done({ ok: false, reason: "pending_ssl" });
      } else if (ingressStatus.status === "dns_error") {
        return done({
          ok: false,
          reason: "requires_cname_configuration",
          cnames: ingressStatus.cnames ?? [{ name: domainToCheck, value: customDomainCnames[0], ok: false }],
        });
      } else {
        return done({ ok: false, reason: "internal_error" });
      }
    } catch (e) {
      log.atError().withCause(e).log(`Error checking ingress status for ${domainToCheck}`);
      return done({ ok: false, reason: "internal_error" });
    }
  })
  .toNextApiHandler();

export async function getWildcardDomains(workspaceId: string): Promise<string[]> {
  const objs = await db.prisma().configurationObject.findMany({
    where: {
      workspaceId: workspaceId,
      deleted: false,
      type: "domain",
      workspace: { deleted: false },
    },
  });
  return objs
    .map(obj => {
      const config = obj.config as any;
      return config.name;
    })
    .filter(name => name.startsWith("*"));
}
