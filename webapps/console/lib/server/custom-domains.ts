import { db } from "./db";
import dns from "dns";
import { getLog, requireDefined } from "juava";
import { httpAgent, httpsAgent } from "./http-agent";
import { z } from "zod";
import { WorkspaceDbModel } from "../../prisma/schema";
import { Prisma, PrismaClient } from "@prisma/client";
import { ApiError } from "../shared/errors";
import { getServerEnv } from "./serverEnv";
import {
  allowVerifyAttempt,
  applyTakeover,
  assertPendingLimit,
  deletedWorkspaces,
  enforceWouldServeNothing,
  enforcementInForce,
  HolderChanged,
  normalizeName,
  planTakeover,
  recordPendingClaims,
  type TakeoverPlan,
  verificationActive,
  verificationEnforced,
} from "./domain-verification";

type DomainAvailability =
  | { available: true; usedInWorkspaces?: never }
  // claimStatus: under enforce, what kind of claim holds the name (a verified one can lapse and be taken over, a grandfathered one cannot)
  | { available: false; usedInWorkspace: string; claimStatus?: "verified" | "grandfathered" };

export const customDomainCnames = getServerEnv().CUSTOM_DOMAIN_CNAMES?.split(",");

export function checkDomain(domain: string): boolean {
  return !!domain.match(/^(?:[*][.])?(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/);
}
/**
 * Tells if the given domain is used in other workspaces.
 */
export async function isDomainAvailable(
  domain: string,
  workspace: z.infer<typeof WorkspaceDbModel>,
  client: Pick<PrismaClient, "$queryRaw" | "domainClaim" | "workspace" | "globalProps"> = db.prisma()
): Promise<DomainAvailability> {
  const workspaceId = workspace.id;
  const siblings = (workspace.featuresEnabled ?? [])
    .filter(f => f.startsWith("sibling="))
    .flatMap(f => f.replace("sibling=", "").split(","));
  siblings.push(workspaceId);

  // JITSU-304 phase 2. Under enforce a name conflicts only with the SAME name held (verified or grandfathered) by another live workspace: a
  // pending claim holds nothing, and a parent and a child held by different workspaces do not conflict, because each has to be proven on its
  // own (the TXT record is at the name or at an ancestor, which only the zone's owner can edit). Wildcards are not proven in this version, so a
  // wildcard name keeps the rule below. The rule applies when enforcement is in effect, not only when the mode says so: while the circuit breaker has
  // enforce behave as observe (nothing is served and nothing ever was) the export serves every name that a stream lists, so the old rule has to keep a
  // second workspace from saving a name that is already in use.
  if (verificationEnforced() && !domain.trim().startsWith("*") && !(await enforceWouldServeNothing(client))) {
    const name = normalizeName(domain);
    const holders = await client.domainClaim.findMany({
      where: { domain: name, status: { in: ["verified", "grandfathered"] }, workspaceId: { notIn: siblings } },
      select: { workspaceId: true, status: true },
    });
    const gone = await deletedWorkspaces(
      client as PrismaClient,
      holders.map(h => h.workspaceId)
    );
    const holder = holders.find(h => !gone.has(h.workspaceId));
    return holder
      ? {
          available: false,
          usedInWorkspace: holder.workspaceId,
          claimStatus: holder.status as "verified" | "grandfathered",
        }
      : { available: true };
  }

  const domainSuffix = domain.replace(/^[*]/, "");
  const fullTextPattern = `%${domainSuffix.toLowerCase()}%`;
  const pattern = `%${domainSuffix.toLowerCase()}`;
  // objects of a deleted workspace stay in the table, but no longer route, so they do not hold the domain
  const dirtyList = (await client.$queryRaw`
      select id,type, "workspaceId", config->'domains' as domains
      from newjitsu."ConfigurationObject"
      where type = 'stream'
        and config::TEXT ilike ${fullTextPattern}
        and "workspaceId" not in (${Prisma.join(siblings)})
        and "workspaceId" not in (select id from newjitsu."Workspace" where deleted = true)
        and deleted = false
      union
      select id,type, "workspaceId", jsonb_build_array(config->'name') as domains
      from newjitsu."ConfigurationObject"
      where type = 'domain'
        and (config->>'name' ilike ${pattern} or ${domain.toLowerCase()} ilike REPLACE(config->>'name','*','%') )
        and "workspaceId" not in (${Prisma.join(siblings)})
        and "workspaceId" not in (select id from newjitsu."Workspace" where deleted = true)
        and deleted = false
  `) as { id: string; workspaceId: string; domains: string[] }[];

  // Same domain or a subdomain of it, on a label boundary: `not.example.com` is not under `t.example.com`
  const bare = domainSuffix.toLowerCase();
  const isUnder = (d: string) => {
    const other = d.toLowerCase();
    return bare.startsWith(".") ? other.endsWith(bare) : other === bare || other.endsWith("." + bare);
  };
  const list = dirtyList.filter(({ domains }) => {
    return (
      (domains || []).filter(isUnder).length > 0 ||
      (domains || []).filter(d => {
        return d.startsWith("*") && domain.toLowerCase().endsWith(d.toLowerCase().replace(/^[*]/, ""));
      }).length > 0
    );
  });

  if (list.length > 0) {
    return { available: false, usedInWorkspace: list[0].workspaceId };
  } else {
    return { available: true };
  }
}

/**
 * isDomainAvailable() for the VALIDATION of a save. Under enforce a name held by another workspace's VERIFIED claim is not refused here: it may be taken
 * over by the write itself (writeClaimingDomains), which decides in its own transaction and refuses it there if the takeover does not hold. A
 * grandfathered holder, and every holder outside enforce, is refused here as before.
 */
export async function isDomainAvailableForSave(
  domain: string,
  workspace: z.infer<typeof WorkspaceDbModel>
): Promise<DomainAvailability> {
  const first = await isDomainAvailable(domain, workspace);
  if (!first.available && verificationEnforced() && first.claimStatus === "verified") {
    return { available: true };
  }
  return first;
}

/** Domains an object of this type claims: stream `domains`, domain `name`. */
function claimedDomains(type: string, object: any): string[] {
  const names = type === "stream" ? object?.domains : type === "domain" ? [object?.name] : [];
  return (names ?? []).filter(Boolean).map((d: string) => d.trim().toLowerCase());
}

/**
 * isDomainAvailable() followed by an insert is check-then-act: two workspaces claiming the same domain at the same
 * moment both pass the check. Writes that claim a domain run under one global lock and repeat the check after taking
 * it, so the second claim sees the first (the lock is released at commit). The repeat runs on the transaction's own
 * connection: a second one from the pool could starve when the pool is small or full of claims waiting for the lock.
 */
export async function writeClaimingDomains<T>(
  prisma: PrismaClient,
  workspace: z.infer<typeof WorkspaceDbModel>,
  type: string,
  object: unknown,
  write: (db: Prisma.TransactionClient) => Promise<T>,
  // takenOver: filled, after the commit, with the names this save took over from another workspace, so the caller can provision them.
  // existing: the object as it is stored, for an update. Under enforce a name that is already on it is not claimed again (see `attached` below).
  // attachedNames: filled, after the commit, with the names this write attaches, so the caller can look at their claims again (see provisionAfterSave).
  // existingId: the stored object that an update changes. Which names are "unchanged" is decided from that row as it is stored when the write runs, under the lock;
  // `existing` (read before the transaction, and possibly out of date) only decides which names are looked at before it.
  opts: {
    clientIp?: string | null;
    takenOver?: string[];
    existing?: unknown;
    existingId?: string;
    attachedNames?: string[];
  } = {}
): Promise<T> {
  const domains = claimedDomains(type, object);
  if (domains.length === 0) return write(prisma);
  // The names this write ATTACHES. Under enforce a takeover leaves the name on the former holder's stream, withheld from routing and not removed, and an edit of
  // that stream that does not touch the name (its name, a write key) saves the whole merged object: claiming every name of it again would send the former holder
  // to the takeover of a name that the current holder proves, and refuse the edit. A name that was already on the stored object is not claimed again; every
  // other mode keeps the rule as it was.
  const stored = new Set(claimedDomains(type, opts.existing));
  const already = (await enforcementInForce(prisma)) ? stored : new Set<string>();
  const attached = domains.filter(d => !already.has(d));
  // JITSU-304 phase 2: a name held by another workspace's verified claim is taken over by this save if the new workspace proves it in DNS and the holder's
  // proof is gone. DNS is looked at HERE, before the transaction (it must not run while the global lock is held); the changes are made INSIDE it, so a
  // save that fails anywhere takes the takeover with it. The attempts count against the workspace and the client address, like the verify route.
  const plans: TakeoverPlan[] = [];
  if (verificationEnforced()) {
    // each hostname once (a stream may list one twice), and the first one that cannot be taken over refuses the save: it would be refused anyway, and
    // the checks of the others would only use up the allowance of the workspace
    for (const domain of new Set(attached)) {
      const availability = await isDomainAvailable(domain, workspace);
      if (availability.available || availability.claimStatus !== "verified") continue;
      if (!allowVerifyAttempt(workspace.id, Date.now(), opts.clientIp)) {
        throw new ApiError("Too many verification attempts, try again in a minute", { status: 429 });
      }
      const plan = await planTakeover(prisma, workspace.id, domain);
      if (!plan) {
        // no plan can also mean the claim that made the name unavailable is gone since it was read (an admin removed it): then there is nothing to take over
        // and the save goes on. It is refused only if the name is still held.
        if (!(await isDomainAvailable(domain, workspace)).available) {
          throw new ApiError(`Domain ${domain} is already in use by other workspace`);
        }
        continue;
      }
      plans.push(plan);
    }
  }
  const written = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('domain-claim', 0))`;
    for (const plan of plans) {
      try {
        await applyTakeover(tx, workspace.id, plan);
      } catch (e: any) {
        // the holder changed since it was checked, or another workspace was recorded as the owner: the name is held after all
        if (e instanceof HolderChanged || e?.code === "P2002") {
          throw new ApiError(`Domain ${plan.domain} is already in use by other workspace`);
        }
        throw e;
      }
    }
    // What is stored now, read under the lock that the write itself takes on the row (it updates it next): another edit may have removed a name while this one
    // waited, and a copy read before the transaction would let the write put it back after another workspace has been given it.
    let storedNow = new Set<string>();
    if (opts.existingId) {
      const rows = await tx.$queryRaw<{ config: unknown }[]>`
        select config from newjitsu."ConfigurationObject"
        where id = ${opts.existingId} and "workspaceId" = ${workspace.id} and deleted = false
        for update
      `;
      storedNow = new Set(claimedDomains(type, rows[0]?.config));
    }
    const inForceNow = await enforcementInForce(tx);
    for (const domain of domains) {
      const unchanged = storedNow.has(domain);
      if (unchanged && inForceNow) {
        continue; // already on the stored object: not claimed again (see above)
      }
      if (!(await isDomainAvailable(domain, workspace, tx)).available) {
        // The rules of enforcement have just been used on a name that the edit leaves alone, and the rollout guard was on when this was decided: an administrator's
        // first grant ended the fallback in between. The guard only ever moves from the fallback to in force, so deciding again here is enough.
        if (unchanged && (await enforcementInForce(tx))) {
          continue;
        }
        throw new ApiError(`Domain ${domain} is already in use by other workspace`);
      }
    }
    const result = await write(tx);
    // JITSU-304: remember that this workspace claims the names, to show and later check their proof of ownership.
    // Nothing is withheld because of it while DOMAIN_VERIFICATION is observe, and nothing at all while it is off.
    if (verificationActive()) {
      await recordPendingClaims(tx, workspace.id, domains);
    }
    // under enforce a workspace may not pile up claims that nobody has proven: past the limit the whole write is undone
    if (verificationEnforced()) {
      await assertPendingLimit(tx, workspace.id);
    }
    return result;
  });
  opts.takenOver?.push(...plans.map(p => p.domain));
  opts.attachedNames?.push(...new Set(attached));
  return written;
}

export async function resolveCname(domain: string): Promise<string | undefined> {
  try {
    return await new Promise((resolve, reject) => {
      dns.resolveCname(domain, (err, addresses) => {
        if (err) {
          reject(err);
        } else {
          if (addresses.length === 1) {
            resolve(addresses[0]);
          } else if (!addresses || addresses.length === 0) {
            resolve(undefined);
          } else {
            getLog()
              .atWarn()
              .log(`Domain ${domain} has multiple CNAME records: ${addresses.join(", ")}. Using first one`);
            resolve(addresses[0]);
          }
        }
      });
    });
  } catch (e) {
    getLog().atError().withCause(e).log(`Domain ${domain} has no CNAME records`);
    return undefined;
  }
}

export async function isDomainCnameValid(domain: string): Promise<boolean> {
  let cnameRecord: string | undefined;
  try {
    cnameRecord = await resolveCname(domain);
    return await checkCname(cnameRecord);
  } catch (e) {
    getLog().atError().withCause(e).log(`Domain ${domain} has no CNAME records`);
    return false;
  }
}

export async function checkCname(cname?: string): Promise<boolean> {
  if (!customDomainCnames || customDomainCnames.length == 0) {
    throw new Error(`CUSTOM_DOMAIN_CNAMES is not set. isCnameValid() should not be called`);
  }
  return !!(cname && customDomainCnames.includes(cname.toLowerCase()));
}

export async function checkOrAddToIngress(domain: string, signal?: AbortSignal): Promise<any> {
  const serverEnv = getServerEnv();
  const ingmgrURLEnv = requireDefined(serverEnv.INGMGR_URL, "env INGMGR_URL is not defined");
  const ingmgrAuthKey = serverEnv.INGMGR_AUTH_KEY ?? "";
  const isHttps = ingmgrURLEnv.startsWith("https://");
  const options: any = {
    agent: (isHttps ? httpsAgent : httpAgent)(),
    headers: {},
    signal,
  };
  if (ingmgrAuthKey) {
    options.headers["Authorization"] = `Bearer ${ingmgrAuthKey}`;
  }
  try {
    const response = await fetch(ingmgrURLEnv + "/api/domain?name=" + domain, options);
    return await response.json();
  } catch (e: any) {
    return { error: e.message };
  }
}
