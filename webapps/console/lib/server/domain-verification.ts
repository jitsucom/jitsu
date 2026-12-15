import { createHmac } from "node:crypto";
import dns from "node:dns";
import type { Prisma, PrismaClient } from "@prisma/client";
import { getServerEnv } from "./serverEnv";
import { getServerLog } from "./log";
import { ApiError } from "../shared/errors";
import type { DomainVerificationInfo } from "../shared/domain-check-response";

/**
 * JITSU-304: proof that a workspace controls the DNS of a hostname it claims.
 *
 * The proof is a TXT record at `_jitsu-challenge.<name>` (not at the host itself: a name that has a CNAME cannot hold another
 * record type) whose value is derived from a server key, the workspace and that exact name. The same check is tried at each
 * ancestor of the name, expecting the value computed for THAT ancestor, so proving a parent is a deliberate choice of the owner
 * of the zone. Nothing here changes what is served: phase 0 only records and shows the state (mode `observe`).
 */
const log = getServerLog("domain-verification");

export const VALUE_PREFIX = "jitsu-domain-verification=";
export const CHALLENGE_LABEL = "_jitsu-challenge";
// the name itself plus its ancestors, never a single label (`com`)
const MAX_CANDIDATES = 6;
const MAX_DNS_NAME = 253;

export type VerificationMode = "off" | "observe" | "enforce";

let warnedNoKey = false;

/**
 * `off` (default) | `observe` (record and show, withhold nothing) | `enforce` (only verified and grandfathered claims are served); any
 * other value is `off`. `enforce` needs a key to issue the values: without one nobody can prove a name, and an error thrown here would
 * reach the export that ingest reads, so it degrades to `observe` and logs an error instead.
 */
export function verificationMode(): VerificationMode {
  const raw = getServerEnv().DOMAIN_VERIFICATION?.trim().toLowerCase();
  if (!raw || raw === "off") {
    return "off";
  }
  if (raw === "observe") {
    return "observe";
  }
  if (raw === "enforce") {
    if (verificationKeys().length === 0) {
      if (!warnedNoKey) {
        warnedNoKey = true;
        log.atError().log("DOMAIN_VERIFICATION=enforce needs DOMAIN_VERIFICATION_KEYS: behaving as observe");
      }
      return "observe";
    }
    return "enforce";
  }
  log.atWarn().log(`DOMAIN_VERIFICATION=${raw} is not off, observe or enforce: treated as off`);
  return "off";
}

export const verificationActive = () => verificationMode() !== "off";
/** True only in `enforce` with a key: the one mode in which a name that is not verified or grandfathered is withheld. */
export const verificationEnforced = () => verificationMode() === "enforce";

/** The first key issues values, all of them are accepted when checking (a rotation adds a new first key). */
export function verificationKeys(): string[] {
  return (getServerEnv().DOMAIN_VERIFICATION_KEYS ?? "")
    .split(",")
    .map(k => k.trim())
    .filter(Boolean);
}

export function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, "");
}

export function challengeHost(name: string): string {
  return `${CHALLENGE_LABEL}.${normalizeName(name)}`;
}

/** The TXT value for (workspace, name): bound to both, hides the workspace id, does not reveal the key. */
export function challengeValue(key: string, workspaceId: string, name: string): string {
  const mac = createHmac("sha256", key)
    .update(`jitsu-domain-verification|v1|${workspaceId}|${normalizeName(name)}`)
    .digest("base64url");
  return VALUE_PREFIX + mac;
}

/** The name and its ancestors, nearest first: `a.b.example.com` -> a.b.example.com, b.example.com, example.com. Wildcards: none. */
export function candidateNames(name: string): string[] {
  const n = normalizeName(name);
  if (!n || n.includes("*") || n.length > 253) {
    return [];
  }
  const labels = n.split(".");
  if (labels.length < 2 || labels.some(l => l === "")) {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < labels.length - 1 && out.length < MAX_CANDIDATES; i++) {
    const candidate = labels.slice(i).join(".");
    // the record is at `_jitsu-challenge.` + the name, and a DNS name is at most 253 characters: a candidate whose record could
    // not be published is not offered (its shorter ancestors can still be)
    if (challengeHost(candidate).length <= MAX_DNS_NAME) {
      out.push(candidate);
    }
  }
  return out;
}

/** What the customer can add: one record per candidate name, computed with the first key. Empty without a key. */
export function challengeRecords(workspaceId: string, name: string, keys = verificationKeys()) {
  if (keys.length === 0) {
    return [];
  }
  return candidateNames(name).map(scope => ({
    scope,
    host: challengeHost(scope),
    value: challengeValue(keys[0], workspaceId, scope),
  }));
}

/** Resolves the TXT records of a host as the chunks of each record, like dns.resolveTxt. */
export type TxtResolver = (host: string) => Promise<string[][]>;

/** Public resolvers by default, not the cluster DNS: split-horizon and negative caching would make the answer depend on the pod. */
export function defaultResolver(): TxtResolver {
  const servers = (getServerEnv().DOMAIN_VERIFICATION_DNS_SERVERS ?? "1.1.1.1,8.8.8.8")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  return async host => {
    const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
    resolver.setServers(servers);
    return resolver.resolveTxt(host);
  };
}

export type OwnershipCheck = { verified: true; via: string; value: string } | { verified: false; error?: string };

// the answer "there is no such record", not a failure of the lookup
const NO_RECORD = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

/** All the lookups of one verification together may take this long: an unreachable DNS server must not hang a request. */
export const LOOKUP_DEADLINE_MS = 5000;

export async function checkOwnership(
  workspaceId: string,
  name: string,
  opts: { resolver?: TxtResolver; keys?: string[]; deadlineMs?: number } = {}
): Promise<OwnershipCheck> {
  const keys = opts.keys ?? verificationKeys();
  if (keys.length === 0) {
    return { verified: false, error: "no verification key is configured" };
  }
  const resolver = opts.resolver ?? defaultResolver();
  const candidates = candidateNames(name);

  // The names are looked up at the same time, under one deadline: one after another, each with its own timeouts, an
  // unreachable DNS server held a four-label name for 23 seconds. Whatever has arrived when the deadline passes is used.
  const answers = new Map<string, { records?: string[][]; error?: any }>();
  const lookups = Promise.all(
    candidates.map(async candidate => {
      try {
        answers.set(candidate, { records: await resolver(challengeHost(candidate)) });
      } catch (error) {
        answers.set(candidate, { error });
      }
    })
  );
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    lookups,
    new Promise<void>(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, opts.deadlineMs ?? LOOKUP_DEADLINE_MS);
    }),
  ]);
  clearTimeout(timer);

  let error: string | undefined;
  // nearest name first, as before
  for (const candidate of candidates) {
    const answer = answers.get(candidate);
    if (!answer) {
      continue;
    }
    if (!answer.records) {
      if (!NO_RECORD.has(answer.error?.code)) {
        error = `lookup of ${challengeHost(candidate)} failed: ${answer.error?.code ?? "unknown error"}`;
      }
      continue;
    }
    const expected = new Set(keys.map(key => challengeValue(key, workspaceId, candidate)));
    for (const chunks of answer.records) {
      // one TXT record can arrive as several strings
      const value = chunks.join("").trim();
      if (expected.has(value)) {
        return { verified: true, via: candidate, value };
      }
    }
  }
  if (timedOut && !error) {
    error = "the DNS lookup timed out";
  }
  return { verified: false, error };
}

type Client = Pick<PrismaClient, "domainClaim"> | Prisma.TransactionClient;

/**
 * The ids, among `workspaceIds`, of workspaces that are deleted. The objects of a deleted workspace stay in the table but no
 * longer route, and isDomainAvailable already lets another workspace take their names: a claim row of such a workspace must not
 * hold a name either.
 */
export async function deletedWorkspaces(
  prisma: Pick<PrismaClient, "workspace">,
  workspaceIds: string[]
): Promise<Set<string>> {
  if (workspaceIds.length === 0) {
    return new Set();
  }
  const rows = await prisma.workspace.findMany({
    where: { id: { in: [...new Set(workspaceIds)] }, deleted: true },
    select: { id: true },
  });
  return new Set(rows.map(r => r.id));
}

/** Removes the claim rows of deleted workspaces for the given names, so they neither hold a name nor block the unique index. */
export async function releaseDeletedHolders(prisma: PrismaClient, domains: string[]): Promise<void> {
  const rows = await prisma.domainClaim.findMany({
    where: { domain: { in: domains }, status: { in: ["verified", "grandfathered"] } },
    select: { workspaceId: true },
  });
  const gone = await deletedWorkspaces(
    prisma,
    rows.map(r => r.workspaceId)
  );
  if (gone.size > 0) {
    await prisma.domainClaim.deleteMany({ where: { domain: { in: domains }, workspaceId: { in: [...gone] } } });
  }
}

/** Records a `pending` claim for each name that has none. Existing rows, verified or not, are left exactly as they are. */
export async function recordPendingClaims(client: Client, workspaceId: string, names: string[]): Promise<void> {
  const domains = [...new Set(names.map(normalizeName))].filter(n => candidateNames(n).length > 0);
  if (domains.length === 0) {
    return;
  }
  await client.domainClaim.createMany({
    data: domains.map(domain => ({ workspaceId, domain })),
    skipDuplicates: true,
  });
}

/**
 * The names that may be served, as `<workspaceId>|<name>`: the claims that are verified or grandfathered. Read only in `enforce` mode by the
 * export that ingest consumes; a name with no claim, or a pending one, is not in it.
 */
export async function servedClaims(client: Pick<PrismaClient, "domainClaim">): Promise<Set<string>> {
  const rows = await client.domainClaim.findMany({
    where: { status: { in: ["verified", "grandfathered"] } },
    select: { workspaceId: true, domain: true },
  });
  return new Set(rows.map(r => servedKey(r.workspaceId, r.domain)));
}

/**
 * Is enforcement in force, that is: DOMAIN_VERIFICATION=enforce and the claims are what decides which names are served? While the rollout guard is on (see
 * enforceWouldServeNothing) the export publishes every name as it is stored, and the conflict check between workspaces is all that keeps a name from being
 * served for two of them, so nothing that relaxes that check may apply then.
 */
export async function enforcementInForce(client: Pick<PrismaClient, "domainClaim" | "globalProps">): Promise<boolean> {
  return verificationEnforced() && !(await enforceWouldServeNothing(client));
}

/** True when this workspace has proven the name (verified) or had it grandfathered: the only claims that may be served or provisioned. */
export async function isServedClaim(
  client: Pick<PrismaClient, "domainClaim">,
  workspaceId: string,
  name: string
): Promise<boolean> {
  const row = await client.domainClaim.findUnique({
    where: { workspaceId_domain: { workspaceId, domain: normalizeName(name) } },
    select: { status: true },
  });
  return row?.status === "verified" || row?.status === "grandfathered";
}

/**
 * Is the name served to some workspace, the way the streams export serves it? Under enforce ingest exports a name for a workspace that has a served claim
 * (verified or grandfathered) AND still lists it (a stream or a workspace domain, compared in the canonical spelling) and is not deleted. The Caddy ask route
 * answers from the same facts, so that a name that ingest serves never has its certificate refused.
 */
export async function isNameServed(client: Pick<PrismaClient, "$transaction">, name: string): Promise<boolean> {
  const domain = normalizeName(name);
  // One snapshot for the claim, the workspaces and the objects: read apart, a revoke of a claim followed by a save of the name can fall between the reads, and
  // the first one sees a proof that the second one's configuration never had at the same time.
  return client.$transaction(
    async tx => {
      const claims = await tx.domainClaim.findMany({
        where: { domain, status: { in: ["verified", "grandfathered"] } },
        select: { workspaceId: true },
      });
      if (claims.length === 0) {
        return false;
      }
      const gone = await deletedWorkspaces(
        tx,
        claims.map(c => c.workspaceId)
      );
      for (const { workspaceId } of claims) {
        if (!gone.has(workspaceId) && (await isSavedName(tx, workspaceId, domain))) {
          return true;
        }
      }
      return false;
    },
    { isolationLevel: "RepeatableRead", timeout: 10_000, maxWait: 5_000 }
  );
}

/** The name, in `GlobalProps`, of the record that a claim has been served at least once. */
export const SERVED_MARKER = "domainClaimsServed";

/**
 * Records that a claim has been served (verified or grandfathered). It is written at every place that makes a claim served: a verification, a takeover, an
 * administrator's grant and the backfill. It is how the circuit breaker below tells a claim table that was never filled from one whose claims were all revoked
 * afterwards. Once written it is never changed, so it is created only when none exists (`GlobalProps.name` is not unique, and a second one would be harmless).
 * It is written inside the transaction of the write that serves the claim, where there is one.
 */
export async function markClaimsServed(client: Pick<PrismaClient, "globalProps">, now = new Date()): Promise<void> {
  if (!(await claimsEverServed(client))) {
    await client.globalProps.create({ data: { name: SERVED_MARKER, value: { firstServedAt: now.toISOString() } } });
  }
}

export async function claimsEverServed(client: Pick<PrismaClient, "globalProps">): Promise<boolean> {
  const marker = await client.globalProps.findFirst({ where: { name: SERVED_MARKER }, select: { id: true } });
  return !!marker;
}

/**
 * The circuit breaker of `enforce`: true when the claim table holds no verified or grandfathered claim and none has ever been served (the backfill has not run,
 * or it failed, or it left every name unresolved). Withholding every name of every workspace is an outage, not an enforcement: the export would carry no custom
 * domain and the Caddy ask route would refuse every certificate. The callers then behave as in `observe`, and this logs the state as an error so that it gets
 * noticed. Same idea as `enforce` without a key, which also degrades to `observe`.
 *
 * Once a claim has been served (see `markClaimsServed`) an empty served set is no longer that state: it is what is left after an administrator revoked every
 * claim, and enforcement stays on. Falling back to `observe` there would serve every name that has no proof, which is the opposite of what a revoke asks for.
 */
export async function enforceWouldServeNothing(
  client: Pick<PrismaClient, "domainClaim" | "globalProps">
): Promise<boolean> {
  const served = await client.domainClaim.findFirst({
    where: { status: { in: ["verified", "grandfathered"] } },
    select: { id: true },
  });
  if (served) {
    return false;
  }
  if (await claimsEverServed(client)) {
    return false;
  }
  log
    .atError()
    .log(
      "DOMAIN_VERIFICATION=enforce but no domain claim is verified or grandfathered (backfill not run?): behaving as observe"
    );
  return true;
}

export const servedKey = (workspaceId: string, name: string) => `${workspaceId}|${normalizeName(name)}`;

/**
 * Refuses a write (by throwing, inside its transaction) that leaves the workspace with more than MAX_PENDING_CLAIMS names waiting for their
 * proof. Only names its live stream and domain objects still list count, and only those that are not served: a verified or grandfathered name, a
 * name of a deleted object, and a row of a name that was dropped do not. A name with no claim row counts, since it is withheld all the same.
 */
export async function assertPendingLimit(client: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  const objects = await client.configurationObject.findMany({
    where: { workspaceId, deleted: false, type: { in: ["stream", "domain"] } },
    select: { type: true, config: true },
  });
  const listed = new Set<string>();
  for (const o of objects) {
    const c = (o.config ?? {}) as { domains?: unknown; name?: unknown };
    const names = o.type === "stream" ? (Array.isArray(c.domains) ? c.domains : []) : [c.name];
    for (const n of names) {
      if (typeof n === "string") listed.add(normalizeName(n));
    }
  }
  // a configured name is waiting when it is not served: pending, or with no claim at all (a backfill conflict leaves such names)
  const supported = [...listed].filter(n => candidateNames(n).length > 0);
  const served = await client.domainClaim.count({
    where: { workspaceId, status: { in: ["verified", "grandfathered"] }, domain: { in: supported } },
  });
  const waiting = supported.length - served;
  if (waiting > MAX_PENDING_CLAIMS) {
    throw new ApiError(
      `At most ${MAX_PENDING_CLAIMS} domain names can wait for ownership verification at once: verify or remove some of them first`,
      { status: 400 }
    );
  }
}

export type ClaimState = {
  status: "none" | "pending" | "verified" | "grandfathered";
  verifiedVia?: string;
  lastCheckedAt?: Date;
  lastError?: string;
};

export async function claimState(client: Client, workspaceId: string, name: string): Promise<ClaimState> {
  const row = await client.domainClaim.findUnique({
    where: { workspaceId_domain: { workspaceId, domain: normalizeName(name) } },
  });
  if (!row) {
    return { status: "none" };
  }
  return {
    status: row.status as ClaimState["status"],
    verifiedVia: row.verifiedVia ?? undefined,
    lastCheckedAt: row.lastCheckedAt ?? undefined,
    lastError: row.lastError ?? undefined,
  };
}

/** The block the editor shows. Undefined when verification is off, so the response of a workspace without it does not change. */
export async function verificationInfo(
  client: Client,
  workspaceId: string,
  name: string
): Promise<DomainVerificationInfo | undefined> {
  if (!verificationActive()) {
    return undefined;
  }
  // said only when it is so, so the answers of observe and off do not change
  const enforced = verificationEnforced() ? ({ enforced: true } as const) : {};
  if (candidateNames(name).length === 0) {
    return { status: "unsupported", ...enforced };
  }
  const records = challengeRecords(workspaceId, name);
  if (records.length === 0) {
    return { status: "unconfigured", ...enforced };
  }
  const state = await claimState(client, workspaceId, name);
  // the record of the name itself is offered when it fits in a DNS name; a very long name gets its ancestors only
  const own = records.find(r => r.scope === normalizeName(name));
  return {
    ...enforced,
    status: state.status,
    txt: own ? { host: own.host, value: own.value } : undefined,
    ancestors: records.filter(r => r !== own).map(r => ({ scope: r.scope, host: r.host, value: r.value })),
    verifiedVia: state.verifiedVia,
    lastCheckedAt: state.lastCheckedAt?.toISOString(),
    lastError: state.lastError,
  };
}

export type VerifyOutcome = "verified" | "not_found" | "held_by_other_workspace" | "error" | "unsupported";

const HELD = "held by another workspace";
/** The holder's claim, or the workspace that was to receive the name, changed between the checks and the write: the checks no longer say anything about it. */
export class HolderChanged extends Error {}

/**
 * Is the workspace that is about to receive a name still there? A deleted workspace keeps its objects (they only stop routing), so an editor of one still passes the
 * checks of the verify route and its stream still lists the name: it must not take a name over from a live holder.
 */
async function workspaceIsLive(client: Pick<PrismaClient, "$queryRaw">, workspaceId: string): Promise<boolean> {
  // FOR SHARE, kept until the transaction ends: a plain read does not stop the workspace from being deleted between this check and the commit of the takeover, and the
  // name would then be moved to a workspace that the streams export leaves out. A delete waits for the transaction; one that committed before is seen here.
  const rows = await client.$queryRaw<{ deleted: boolean | null }[]>`
    select deleted from newjitsu."Workspace" where id = ${workspaceId} for share
  `;
  return rows.length === 1 && !rows[0].deleted;
}
const LAPSED = "the proof is no longer in DNS: the name was taken over by a workspace that proves it";

/**
 * Does a verified holder still prove its name? Looks for the exact TXT value it was verified with, at the name it was verified through. `gone` is
 * the answer "there is no such record, or the value is not there"; a lookup that fails or runs out of time is `unknown` and is NOT a lapse: a DNS
 * blip must not cost a customer its name.
 */
async function holderProof(
  holder: { verifiedVia: string | null; verifiedValue: string | null },
  resolver: TxtResolver,
  deadlineMs = LOOKUP_DEADLINE_MS
): Promise<"present" | "gone" | "unknown"> {
  if (!holder.verifiedVia || !holder.verifiedValue) {
    return "unknown";
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      resolver(challengeHost(holder.verifiedVia)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error("the DNS lookup timed out"), { code: "ETIMEOUT" })),
          deadlineMs
        );
      }),
    ]);
    return records.some(chunks => chunks.join("").trim() === holder.verifiedValue) ? "present" : "gone";
  } catch (e: any) {
    return NO_RECORD.has(e?.code) ? "gone" : "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drops a verified holder to pending, only while its row is the one that was checked: the status, the proof AND the revision (updatedAt). An admin who granted
 * the holder the name while its proof was being looked up must not be undone, and neither must a holder that restored the same TXT record and verified again
 * in between: that keeps the status, the name it was verified through and the value, and moves only the revision. Throws HolderChanged when it changed.
 */
async function demoteHolder(
  client: Pick<PrismaClient, "domainClaim">,
  holder: { id: string; verifiedVia: string | null; verifiedValue: string | null; updatedAt: Date }
): Promise<void> {
  const demoted = await client.domainClaim.updateMany({
    where: {
      id: holder.id,
      status: "verified",
      verifiedVia: holder.verifiedVia,
      verifiedValue: holder.verifiedValue,
      updatedAt: holder.updatedAt,
    },
    data: { status: "pending", verifiedAt: null, verifiedVia: null, verifiedValue: null, lastError: LAPSED },
  });
  if (demoted.count !== 1) {
    throw new HolderChanged();
  }
}

/** What a save needs to take a name over: the holder as it was checked, and the proof this workspace has just shown in DNS. */
export type TakeoverPlan = {
  domain: string;
  holder: { id: string; verifiedVia: string | null; verifiedValue: string | null; updatedAt: Date };
  proof: { via: string; value: string };
};

/**
 * Decides, OUTSIDE any transaction (it looks in DNS), whether this workspace may take `name` over from a verified holder: it proves the name now, and
 * the holder's proof is gone. Nothing is written. A grandfathered holder has no proof to lapse, and a lookup that fails is not a lapse: no plan then.
 * The caller applies the plan with applyTakeover inside the transaction of the save, so a save that fails takes nothing with it.
 */
export async function planTakeover(
  prisma: PrismaClient,
  workspaceId: string,
  name: string,
  opts: { resolver?: TxtResolver; keys?: string[] } = {}
): Promise<TakeoverPlan | undefined> {
  const domain = normalizeName(name);
  if (!verificationEnforced() || candidateNames(domain).length === 0) {
    return undefined;
  }
  const holder = await prisma.domainClaim.findFirst({
    where: { domain, workspaceId: { not: workspaceId }, status: "verified" },
  });
  if (!holder) {
    return undefined;
  }
  const check = await checkOwnership(workspaceId, domain, opts);
  if (!check.verified) {
    return undefined;
  }
  if ((await holderProof(holder, opts.resolver ?? defaultResolver())) !== "gone") {
    return undefined;
  }
  return {
    domain,
    holder: {
      id: holder.id,
      verifiedVia: holder.verifiedVia,
      verifiedValue: holder.verifiedValue,
      updatedAt: holder.updatedAt,
    },
    proof: { via: check.via, value: check.value },
  };
}

/** Applies a plan inside the caller's transaction: the holder drops to pending and this workspace is recorded as the verified owner. */
export async function applyTakeover(
  tx: Pick<PrismaClient, "domainClaim" | "globalProps" | "$queryRaw">,
  workspaceId: string,
  plan: TakeoverPlan,
  now = new Date()
): Promise<void> {
  if (!(await workspaceIsLive(tx, workspaceId))) {
    throw new HolderChanged();
  }
  await demoteHolder(tx, plan.holder);
  const verified = {
    status: "verified",
    verifiedAt: now,
    verifiedVia: plan.proof.via,
    verifiedValue: plan.proof.value,
    lastCheckedAt: now,
    lastError: null,
  };
  await tx.domainClaim.upsert({
    where: { workspaceId_domain: { workspaceId, domain: plan.domain } },
    create: { workspaceId, domain: plan.domain, ...verified },
    update: verified,
  });
  await markClaimsServed(tx, now);
}

/** True when a live stream or domain object of this workspace already lists the name: it is saved, not only in an open form. */
type ObjectRow = { type: string; config: unknown };

/** Does one of these stream or domain objects list the name? Compared in code, on both sides, in the canonical spelling. */
function listsName(objects: ObjectRow[], name: string): boolean {
  const n = normalizeName(name);
  return objects.some(o => {
    const c = (o.config ?? {}) as { domains?: unknown; name?: unknown };
    const names = o.type === "stream" ? (Array.isArray(c.domains) ? c.domains : []) : [c.name];
    return names.some(x => typeof x === "string" && normalizeName(x) === n);
  });
}

export async function isSavedName(
  client: Pick<PrismaClient, "configurationObject">,
  workspaceId: string,
  name: string
): Promise<boolean> {
  // compared in code, on both sides: older consoles stored a name in the spelling it was typed in, and a JSON filter compares text as it is
  const objects = await client.configurationObject.findMany({
    where: { workspaceId, deleted: false, type: { in: ["stream", "domain"] } },
    select: { type: true, config: true },
  });
  return listsName(objects, name);
}

/**
 * isSavedName, reading the objects with a row lock (FOR SHARE) that is kept until the transaction ends. A plain read does not stop an editor from deleting the last
 * stream that lists the name between this check and the commit of the takeover, and the holder would have lost a name that nothing serves any more. With the lock a
 * delete or an edit of those rows waits for the transaction, and one that committed before is seen here (the row is read again after the wait).
 */
async function lockSavedName(
  client: Pick<PrismaClient, "$queryRaw">,
  workspaceId: string,
  name: string
): Promise<boolean> {
  const objects = await client.$queryRaw<ObjectRow[]>`
    select type, config
    from newjitsu."ConfigurationObject"
    where "workspaceId" = ${workspaceId} and deleted = false and type in ('stream', 'domain')
    for share
  `;
  return listsName(objects, name);
}

/**
 * Looks for the proof and records the result. A name already verified or grandfathered for ANOTHER workspace is not taken over
 * here (that is a later phase): the claim stays pending and says why.
 */
export async function verifyClaim(
  prisma: PrismaClient,
  workspaceId: string,
  name: string,
  // takeover: false makes a verified holder keep the name even when its proof is gone. The verify route passes it for a name this workspace has not saved:
  // the takeover is made by the save of the stream (with it, in one transaction), never by a Verify button on a name that is only in an open form.
  opts: { resolver?: TxtResolver; keys?: string[]; now?: Date; takeover?: boolean } = {}
): Promise<{ outcome: VerifyOutcome; error?: string }> {
  const domain = normalizeName(name);
  if (candidateNames(domain).length === 0) {
    return { outcome: "unsupported" };
  }
  const now = opts.now ?? new Date();
  const where = { workspaceId_domain: { workspaceId, domain } };
  const check = await checkOwnership(workspaceId, domain, opts);
  if (!check.verified) {
    await prisma.domainClaim.upsert({
      where,
      create: { workspaceId, domain, lastCheckedAt: now, lastError: check.error ?? null },
      update: { lastCheckedAt: now, lastError: check.error ?? null },
    });
    return check.error ? { outcome: "error", error: check.error } : { outcome: "not_found" };
  }
  // a workspace that was deleted since no longer holds the name
  await releaseDeletedHolders(prisma, [domain]);
  let holder = await prisma.domainClaim.findFirst({
    where: { domain, workspaceId: { not: workspaceId }, status: { in: ["verified", "grandfathered"] } },
  });
  // Rule 2 (enforce only): a VERIFIED holder is re-checked first, and loses the name only if the proof it was verified with is gone from DNS.
  // A grandfathered holder has no stored proof, and a lookup that fails is not a lapse: both keep the name.
  let lapsed: typeof holder = null;
  if (holder && verificationEnforced() && holder.status === "verified" && opts.takeover !== false) {
    if ((await holderProof(holder, opts.resolver ?? defaultResolver())) === "gone") {
      lapsed = holder;
      holder = null;
    }
  }
  if (holder) {
    await prisma.domainClaim.upsert({
      where,
      create: { workspaceId, domain, lastCheckedAt: now, lastError: HELD },
      update: { lastCheckedAt: now, lastError: HELD },
    });
    return { outcome: "held_by_other_workspace", error: HELD };
  }
  const verified = {
    status: "verified",
    verifiedAt: now,
    verifiedVia: check.via,
    verifiedValue: check.value,
    lastCheckedAt: now,
    lastError: null,
  };
  const record = async (client: Pick<PrismaClient, "domainClaim" | "globalProps" | "$queryRaw" | "$executeRaw">) => {
    if (lapsed) {
      // The lock a save takes first (see writeClaimingDomains), so that both take their locks in one order: this one, then the rows of the objects, then the claims.
      await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('domain-claim', 0))`;
      // The receiving side is looked at again here, in the transaction that demotes the holder: the route checked that the name is saved before two DNS lookups, and an
      // edit or a deletion during them, or a workspace that is deleted, must not take the name from a live holder.
      if (
        !(await workspaceIsLive(client, workspaceId)) ||
        (opts.takeover === true && !(await lockSavedName(client, workspaceId, domain)))
      ) {
        throw new HolderChanged();
      }
      await demoteHolder(client, lapsed);
    }
    // A grandfathered claim of this workspace is kept: an administrator may have granted the name while the DNS was being checked, and the grant is what
    // keeps another workspace from taking the name over. Turning it into a verified claim would make it depend on a proof that can lapse.
    let served = false;
    // A row that is neither there for the update nor missing for the insert can only be one that another save recorded in between (a pending claim of a stream saved
    // now): the update is then made again, so that the claim is verified and not left pending behind a result of verified.
    for (let attempt = 0; attempt < 3 && !served; attempt++) {
      const updated = await client.domainClaim.updateMany({
        where: { workspaceId, domain, status: { not: "grandfathered" } },
        data: verified,
      });
      if (updated.count > 0) {
        served = true;
        break;
      }
      const existing = await client.domainClaim.findUnique({ where });
      if (!existing) {
        await client.domainClaim.create({ data: { workspaceId, domain, ...verified } });
        served = true;
      } else if (existing.status === "grandfathered") {
        served = true;
      }
    }
    if (!served) {
      // the transaction is rolled back: nothing is reported as verified, and no record of a served claim is written for it
      throw new Error(`The claim of ${domain} for workspace ${workspaceId} could not be recorded`);
    }
    await markClaimsServed(client, now);
  };
  try {
    // together, so that the name is never without an owner in between, the old holder is not demoted if the new one cannot be recorded, and a claim
    // is never served without the record that a claim has been served (a revoke of it would then switch enforcement off)
    await prisma.$transaction(tx => record(tx));
  } catch (e: any) {
    // the partial unique index (prisma/domain-claim.sql): another workspace was recorded between the check and the write, or the holder changed
    if (e?.code === "P2002" || e instanceof HolderChanged) {
      await prisma.domainClaim.upsert({
        where,
        create: { workspaceId, domain, lastCheckedAt: now, lastError: HELD },
        update: { lastCheckedAt: now, lastError: HELD },
      });
      return { outcome: "held_by_other_workspace", error: HELD };
    }
    throw e;
  }
  return { outcome: "verified" };
}

/** At most this many names of one workspace may wait for their proof at once (enforce only): a claim costs the others nothing until it is proven, so it is capped. */
export const MAX_PENDING_CLAIMS = 50;

const VERIFY_WINDOW_MS = 60_000;
const VERIFY_MAX_PER_WINDOW = 20;
// the same checks from one address, across workspaces: a script that signs up many workspaces gets no more than this
const VERIFY_MAX_PER_IP_WINDOW = 60;
const verifyAttempts = new Map<string, number[]>();

let lastVerifySweep = 0;
/**
 * A key is pruned only when it is used again, and a key that is never used again stayed for ever: one entry for every address that ever reached the limiter. Once a
 * window, the keys whose newest attempt is older than the window are removed, so that memory follows the active traffic. Every key is looked at at most once a window.
 */
function sweepVerifyAttempts(now: number) {
  if (now >= lastVerifySweep && now - lastVerifySweep < VERIFY_WINDOW_MS) {
    return;
  }
  lastVerifySweep = now;
  for (const [key, attempts] of verifyAttempts) {
    if (attempts.length === 0 || now - attempts[attempts.length - 1] >= VERIFY_WINDOW_MS) {
      verifyAttempts.delete(key);
    }
  }
}

/** How many keys the limiter holds now (for the tests of its memory). */
export function verifyLimiterKeyCount(): number {
  return verifyAttempts.size;
}

/** A DNS check per call is cheap but not free: at most 20 a minute per workspace and process. Approximate across replicas. */
export function allowVerifyAttempt(workspaceId: string, now = Date.now(), ip?: string | null): boolean {
  sweepVerifyAttempts(now);
  const take = (key: string, max: number) => {
    const recent = (verifyAttempts.get(key) ?? []).filter(t => now - t < VERIFY_WINDOW_MS);
    verifyAttempts.set(key, recent);
    return recent.length < max;
  };
  const keys: [string, number][] = [[workspaceId, VERIFY_MAX_PER_WINDOW]];
  if (ip) keys.push([`ip:${ip}`, VERIFY_MAX_PER_IP_WINDOW]);
  // both limits are checked before either is spent, so a refused call costs nothing
  if (!keys.every(([key, max]) => take(key, max))) {
    return false;
  }
  for (const [key] of keys) {
    verifyAttempts.get(key)!.push(now);
  }
  return true;
}
