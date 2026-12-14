import { createHmac } from "node:crypto";
import dns from "node:dns";
import type { Prisma, PrismaClient } from "@prisma/client";
import { getServerEnv } from "./serverEnv";
import { getServerLog } from "./log";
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

export type VerificationMode = "off" | "observe";

let warnedEnforce = false;

/** `off` (default) | `observe`. `enforce` is not implemented in phase 0 and behaves as `observe`; any other value is `off`. */
export function verificationMode(): VerificationMode {
  const raw = getServerEnv().DOMAIN_VERIFICATION?.trim().toLowerCase();
  if (!raw || raw === "off") {
    return "off";
  }
  if (raw === "observe") {
    return "observe";
  }
  if (raw === "enforce") {
    if (!warnedEnforce) {
      warnedEnforce = true;
      log.atWarn().log("DOMAIN_VERIFICATION=enforce is not implemented yet: behaving as observe");
    }
    return "observe";
  }
  log.atWarn().log(`DOMAIN_VERIFICATION=${raw} is not off, observe or enforce: treated as off`);
  return "off";
}

export const verificationActive = () => verificationMode() !== "off";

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
export async function deletedWorkspaces(prisma: PrismaClient, workspaceIds: string[]): Promise<Set<string>> {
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
  if (candidateNames(name).length === 0) {
    return { status: "unsupported" };
  }
  const records = challengeRecords(workspaceId, name);
  if (records.length === 0) {
    return { status: "unconfigured" };
  }
  const state = await claimState(client, workspaceId, name);
  // the record of the name itself is offered when it fits in a DNS name; a very long name gets its ancestors only
  const own = records.find(r => r.scope === normalizeName(name));
  return {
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

/**
 * Looks for the proof and records the result. A name already verified or grandfathered for ANOTHER workspace is not taken over
 * here (that is a later phase): the claim stays pending and says why.
 */
export async function verifyClaim(
  prisma: PrismaClient,
  workspaceId: string,
  name: string,
  opts: { resolver?: TxtResolver; keys?: string[]; now?: Date } = {}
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
  const holder = await prisma.domainClaim.findFirst({
    where: { domain, workspaceId: { not: workspaceId }, status: { in: ["verified", "grandfathered"] } },
  });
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
  try {
    await prisma.domainClaim.upsert({ where, create: { workspaceId, domain, ...verified }, update: verified });
  } catch (e: any) {
    // the partial unique index (prisma/domain-claim.sql): another workspace was recorded between the check and the write
    if (e?.code === "P2002") {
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

const VERIFY_WINDOW_MS = 60_000;
const VERIFY_MAX_PER_WINDOW = 20;
const verifyAttempts = new Map<string, number[]>();

/** A DNS check per call is cheap but not free: at most 20 a minute per workspace and process. Approximate across replicas. */
export function allowVerifyAttempt(workspaceId: string, now = Date.now()): boolean {
  const recent = (verifyAttempts.get(workspaceId) ?? []).filter(t => now - t < VERIFY_WINDOW_MS);
  if (recent.length >= VERIFY_MAX_PER_WINDOW) {
    verifyAttempts.set(workspaceId, recent);
    return false;
  }
  recent.push(now);
  verifyAttempts.set(workspaceId, recent);
  return true;
}
