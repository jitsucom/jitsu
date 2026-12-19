import type { PrismaClient } from "@prisma/client";
import type { NextApiRequest } from "next";
import { deepCopy, randomId, requireDefined, rpc } from "juava";
import { SessionUser, SyncOptionsType } from "../schema";
import {
  getAllConfigObjectTypeNames,
  getConfigObjectType,
  parseObject,
  withSchemaDefaults,
} from "../schema/config-objects";
import { containsMaskedSecrets, serviceTargetKindsOf, unmaskSecretsFromOriginal } from "../schema/secrets";
import { getCoreDestinationTypeNonStrict, MASKED_SECRET } from "../schema/destinations";
import { hasAdminProfile, isPlatformAdmin, keyWorkspaceScope, verifyAccess, verifyAccessWithRole } from "../api";
import { describeValidationIssues, prepareZodObjectForDeserialization, validationIssues } from "../zod";
import { ApiError } from "../shared/errors";
import { assertCustomDomainsAllowed, assertIdentityStitchingAllowed } from "./plan-gate";
import { configObjectAuditLog } from "./audit-log";
import { productTelemetryEnabled, trackTelemetryEvent, withProductAnalytics } from "./telemetry";
import { scheduleSync, validateSyncSchedule } from "./sync";
import { getEeServerConnection, isEEAvailable, serviceTokenHeaders } from "./ee";
import { checkOrAddToIngress, writeClaimingDomains } from "./custom-domains";
import { isSavedName, isServedClaim, verificationEnforced } from "./domain-verification";
import { authClientIp } from "./rate-limit/auth";

/**
 * Names a save took over from another workspace (JITSU-304 phase 2) are served as soon as the save commits. The ingress entry and the certificate are made
 * here, after the commit, as the save of a name that was verified before would have made them: a REST or CLI takeover has no editor that calls domain-check
 * afterwards. A failure is logged and does not undo the save; the next domain-check makes the entry.
 */
/**
 * What a save provisions after it has committed: the names it took over, and, under enforce, every name it attached, whose claim is read again now. The filter
 * of the stream reads the claim before the transaction and makes no entry for a name that is pending then; a verification that commits between that read and the
 * commit of the save leaves nobody else to make it (the verify route finds the stream not committed yet). A name whose claim is still not served is skipped by
 * provisionTakenOver without any call to the ingress manager.
 */
async function provisionAfterSave(
  prisma: PrismaClient,
  workspaceId: string,
  takenOver: string[],
  attached: string[],
  provisioned: Set<string>
) {
  attached = attached.filter(n => !provisioned.has(n)); // the filter has sent these to the ingress manager itself
  await provisionTakenOver(
    prisma,
    workspaceId,
    verificationEnforced() ? [...new Set([...takenOver, ...attached])] : takenOver
  );
}

export async function provisionTakenOver(
  prisma: PrismaClient,
  workspaceId: string,
  domains: string[],
  deadlineMs = PROVISION_DEADLINE_MS,
  totalMs = PROVISION_TOTAL_MS
): Promise<void> {
  const started = Date.now();
  for (const domain of domains) {
    // the whole provisioning is bounded too, so a save cannot wait N times the deadline; the names it did not reach are left to domain-check
    const remainingAt = () => totalMs - (Date.now() - started);
    if (remainingAt() <= 0) {
      log
        .atWarn()
        .log(
          `Provisioning of taken over domains stopped after ${totalMs} ms, ${domain} and the rest are left to domain-check`
        );
      return;
    }
    try {
      // the claim may have been revoked since the save committed (an admin, or a takeover by another workspace): enforce would refuse the entry then
      if (verificationEnforced() && !(await isServedClaim(prisma, workspaceId, domain))) {
        log.atInfo().log(`Not provisioning ${domain}: workspace ${workspaceId} no longer holds a served claim on it`);
        continue;
      }
      // Deleting a stream leaves the claims of its names as they are, so the claim does not say that the name is still configured: it is read again before every request.
      if (verificationEnforced() && !(await isSavedName(prisma, workspaceId, domain))) {
        log.atInfo().log(`Not provisioning ${domain}: workspace ${workspaceId} no longer lists it`);
        continue;
      }
      // the lookup above is part of the budget: the time left is measured after it, not before
      const remaining = remainingAt();
      if (remaining <= 0) {
        log
          .atWarn()
          .log(
            `Provisioning of taken over domains stopped after ${totalMs} ms, ${domain} and the rest are left to domain-check`
          );
        return;
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<"timeout">(resolve => {
        timer = setTimeout(() => {
          controller.abort(); // cancel the request itself, not only the wait for it
          resolve("timeout");
        }, Math.min(deadlineMs, remaining));
      });
      const status = await Promise.race([checkOrAddToIngress(domain, controller.signal), deadline]).finally(() =>
        clearTimeout(timer)
      );
      if (status === "timeout") {
        // the request was aborted above, so the next name starts only when this one is no longer outstanding: one request at a time
        log.atWarn().log(`Provisioning of taken over domain ${domain} did not finish in time, left to domain-check`);
        continue;
      }
      log.atInfo().log(`Ingress status for taken over domain ${domain}: ${JSON.stringify(status)}`);
    } catch (e) {
      log.atError().withCause(e).log(`Error provisioning taken over domain ${domain}`);
    }
  }
}

/** How long a save waits for the ingress entry of one name it took over, after it has committed: the save is already done, the rest is left to domain-check. */
const PROVISION_DEADLINE_MS = 10_000;
/** The most a save waits in all for the ingress entries of the names it took over. */
const PROVISION_TOTAL_MS = 30_000;

/** The address of the connection of a request (never a caller-chosen X-Forwarded-For), for the limit of the checks a save may trigger; none for MCP. */
const clientIpOf = (req?: NextApiRequest) => (req ? authClientIp(req) : undefined);
import { omitDeletedList } from "./omit-deleted";
import { getServerLog } from "./log";
import {
  guardModelReferences,
  guardReverseDeliveryChanges,
  validateModelForSave,
  modelMutation,
  recheckModelWarehouse,
} from "./reverse-etl-models";
import { supportsWarehouseReader } from "@jitsu/warehouse-query/src/schema";

const log = getServerLog("config-objects-service");

function missingOpenAiEventPixel(config: any): boolean {
  return config?.destinationType === "openai-ads" && (typeof config.pixelId !== "string" || !config.pixelId.trim());
}

const openAiEventPixelError = () =>
  new ApiError("OpenAI event connections require a Pixel ID on the destination", { status: 400 });

function missingMetaEventPixel(config: any): boolean {
  return (
    config?.destinationType === "facebook-conversions" && (typeof config.pixelId !== "string" || !config.pixelId.trim())
  );
}

const metaEventPixelError = () =>
  new ApiError("Meta event connections require a Pixel / Dataset ID on the destination", { status: 400 });

function eventDestinationError(config: any): ApiError | undefined {
  if (getCoreDestinationTypeNonStrict(config?.destinationType)?.reverseEtlOnly)
    return new ApiError("This destination supports Reverse ETL only, not event connections", { status: 400 });
  if (missingMetaEventPixel(config)) return metaEventPixelError();
  if (missingOpenAiEventPixel(config)) return openAiEventPixelError();
  if (
    config?.destinationType === "google-ads" &&
    !config.conversionActionId?.trim() &&
    !config.conversionActions?.some((value: unknown) => {
      if (typeof value !== "string") return false;
      const equals = value.indexOf("=");
      return equals > 0 && !!value.slice(0, equals).trim() && /^\d+$/.test(value.slice(equals + 1).trim());
    })
  )
    return new ApiError(
      "Google Ads event connections require a default Conversion Action ID or per-event conversion actions",
      { status: 400 }
    );
}

function ingestionDestinationError(config: any): ApiError | undefined {
  if (config?.destinationType === "redshift" && !config.bucket?.trim())
    return new ApiError(
      "Redshift ingestion connections and ordinary syncs require an S3 staging bucket. A source-only Reverse ETL warehouse does not.",
      { status: 400 }
    );
}

export interface ConfigObjectsServiceDeps {
  prisma: PrismaClient;
}

/** Hard cap on the number of workspaces returned per `listWorkspaces` page. */
export const WORKSPACES_PAGE_MAX = 100;

export type LinkUpsert = {
  id?: string;
  fromId: string;
  toId: string;
  type?: string;
  data?: any;
};

export type LinkSelector = { id?: string; fromId?: string; toId?: string };

/**
 * Reusable config-object CRUD, extracted verbatim from the `pages/api/[workspaceId]/config/*`
 * route handlers so non-HTTP callers (the MCP server) share one implementation of validation,
 * secret-masking, input/output filtering, and audit logging.
 *
 * `prisma` is injected for this class's own config-object queries. The shared helpers it
 * delegates to — `verifyAccess`, `configObjectAuditLog`, `trackTelemetryEvent` — still reach
 * for the `db.prisma()` singleton internally; in production that's the same instance, so there
 * is no split-brain. The existing HTTP routes are intentionally left untouched in this PR; they
 * can be migrated onto this service in a follow-up.
 */

/**
 * Non-secret descriptor props attached to create/update/delete_object product-analytics
 * events. `objectSubtype` is the type-specific discriminator (destination kind, connector
 * package, function kind); `connectorVersion` is the connector image version for services
 * (i.e. the version of the `objectSubtype` package). All values are labels/enums — no secrets.
 */
function objectAnalyticsProps(type: string, id: string, config: any): Record<string, any> {
  const objectSubtype =
    type === "destination"
      ? config?.destinationType
      : type === "service"
      ? config?.package
      : type === "function"
      ? config?.kind
      : undefined;
  return {
    objectType: type,
    objectId: id,
    objectName: config?.name,
    ...(objectSubtype ? { objectSubtype } : {}),
    ...(type === "service" && config?.version ? { connectorVersion: config.version } : {}),
  };
}

export class ConfigObjectsService {
  private readonly prisma: PrismaClient;

  constructor(deps: ConfigObjectsServiceDeps) {
    this.prisma = deps.prisma;
  }

  /** Names of config-object types (destination, stream, function, service, domain, notification, …). */
  resourceTypes(): string[] {
    return getAllConfigObjectTypeNames();
  }

  /**
   * Workspaces the user can access (all of them for admins), paginated.
   * `limit` is capped at {@link WORKSPACES_PAGE_MAX}; use `offset` + `hasMore` to page.
   */
  async listWorkspaces(
    user: SessionUser,
    opts: { limit?: number; offset?: number } = {}
  ): Promise<{
    workspaces: { id: string; name: string; slug: string | null }[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  }> {
    const limit = Math.min(Math.max(opts.limit ?? WORKSPACES_PAGE_MAX, 1), WORKSPACES_PAGE_MAX);
    const offset = Math.max(opts.offset ?? 0, 0);
    // A key limited to one workspace lists that one only. A member gets it through the membership, in the query that fetches
    // it, so a member removed meanwhile gets nothing; a platform admin who has not joined it gets it by the admin flag.
    const scope = keyWorkspaceScope(user);
    if (scope) {
      const select = { id: true, name: true, slug: true };
      // one statement on Workspace carries both predicates; an `include` through the membership would load the row in a second one
      const member = await this.prisma.workspace.findFirst({
        where: { id: scope, deleted: false, workspaceAccess: { some: { userId: user.internalId } } },
        select,
      });
      const workspace =
        member ??
        ((await hasAdminProfile(user))
          ? await this.prisma.workspace.findFirst({ where: { id: scope, deleted: false }, select })
          : null);
      const workspaces = workspace && offset === 0 ? [workspace] : [];
      return { workspaces, total: workspace ? 1 : 0, limit, offset, hasMore: false };
    }
    const [total, workspaces] = (await isPlatformAdmin(user))
      ? await Promise.all([
          this.prisma.workspace.count({ where: { deleted: false } }),
          this.prisma.workspace.findMany({
            where: { deleted: false },
            select: { id: true, name: true, slug: true },
            orderBy: { createdAt: "asc" },
            skip: offset,
            take: limit,
          }),
        ])
      : await Promise.all([
          this.prisma.workspaceAccess.count({ where: { userId: user.internalId, workspace: { deleted: false } } }),
          this.prisma.workspaceAccess
            .findMany({
              where: { userId: user.internalId, workspace: { deleted: false } },
              include: { workspace: { select: { id: true, name: true, slug: true } } },
              orderBy: { createdAt: "asc" },
              skip: offset,
              take: limit,
            })
            .then(rows => rows.map(({ workspace }) => workspace)),
        ]);
    return { workspaces, total, limit, offset, hasMore: offset + workspaces.length < total };
  }

  private assertKnownType(type: string) {
    if (!getAllConfigObjectTypeNames().includes(type)) {
      throw new ApiError(`Unknown resource type '${type}'. Known types: ${getAllConfigObjectTypeNames().join(", ")}`, {
        status: 400,
        responseObject: { type },
      });
    }
  }

  // ─── Config objects ───────────────────────────────────────────────────────

  /** Backs `config/[type]/index.ts` GET. */
  async list(user: SessionUser, workspaceId: string, type: string): Promise<any[]> {
    await verifyAccess(user, workspaceId);
    // Reading existing models remains available for cleanup when rollout is off.
    this.assertKnownType(type);
    const configObjectType = getConfigObjectType(type);
    const objects = await this.prisma.configurationObject.findMany({
      where: { workspaceId, type, deleted: false },
      orderBy: { createdAt: "asc" },
    });
    const mapped = objects.map(({ id, workspaceId, config, updatedAt }) => ({
      ...(config as any),
      id,
      workspaceId,
      type,
      updatedAt,
    }));
    return await Promise.all(mapped.map(obj => configObjectType.outputFilter(obj)));
  }

  /** Backs `config/[type]/[id].ts` GET. */
  async get(user: SessionUser, workspaceId: string, type: string, id: string): Promise<any> {
    await verifyAccess(user, workspaceId);
    this.assertKnownType(type);
    const configObjectType = getConfigObjectType(type);
    // Constrain by `type`: outputFilter is chosen from the caller-supplied type, so an
    // id of a different type must not match (else e.g. a destination's secrets could be
    // returned unmasked through the stream filter).
    const object = await this.prisma.configurationObject.findFirst({
      where: { workspaceId, id, type, deleted: false },
    });
    if (!object) {
      throw new ApiError(`${type} with id ${id} does not exist`, { status: 404 });
    }
    const preFilter = { ...((object.config as any) || {}), workspaceId, id, type, updatedAt: object.updatedAt };
    return await configObjectType.outputFilter(preFilter);
  }

  /** Backs `config/[type]/index.ts` POST. Returns the created id. */
  async create(
    user: SessionUser,
    workspaceId: string,
    type: string,
    data: any,
    opts: { req?: NextApiRequest; generateId?: boolean } = {}
  ): Promise<{ id: string }> {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    this.assertKnownType(type);
    const workspace = requireDefined(
      await this.prisma.workspace.findFirst({ where: { id: workspaceId } }),
      `Workspace ${workspaceId} not found`
    );
    const configObjectType = getConfigObjectType(type);
    // Inject type/workspaceId so parseObject sees a complete object. `id` is
    // caller-dependent: the HTTP route requires the client to send it (the base
    // schema mandates it, and a missing id must stay a validation error so client
    // payload bugs surface). An MCP caller passes `data` without an id, so it opts
    // into `generateId` to have one minted here.
    const incoming = { ...data, type, workspaceId, id: data?.id ?? (opts.generateId ? randomId() : undefined) };
    let object = parseObject(type, incoming);
    if (incoming.cloneId) {
      log.atInfo().log(`Unmasking secrets for ${type} clone: ${incoming.id}`);
      if (containsMaskedSecrets(object)) {
        // JITSU-281: the original must be a live object of the same type. Without that, a type that takes any field (a
        // stream) could name a destination or a service and get its stored secrets restored into itself and read back.
        const clonesOriginal = await this.prisma.configurationObject.findFirst({
          where: { id: incoming.cloneId, workspaceId, type, deleted: false },
        });
        if (!clonesOriginal?.config) {
          throw new ApiError(`${type} with id ${incoming.cloneId} does not exist`, { status: 404 });
        }
        object = unmaskSecretsFromOriginal(
          object,
          clonesOriginal.config as any,
          withSchemaDefaults(type, clonesOriginal.config),
          await serviceTargetKindsOf(clonesOriginal.config)
        );
      }
    }
    // JITSU-228: *before* inputFilter, not after. The stream filter calls
    // checkOrAddToIngress() for every submitted domain, which provisions it —
    // so gating afterwards returns 403 to the caller while the externally
    // visible side effect has already happened. Nothing is lost by checking
    // first: domainsOf() trims and lowercases exactly as the filter does.
    await assertCustomDomainsAllowed(user, workspace, type, object, undefined, opts.req);
    const provisioned = new Set<string>();
    object = await configObjectType.inputFilter(object, "create", workspace, undefined, provisioned);
    const inspectedWarehouse =
      type === "model" ? await validateModelForSave(this.prisma, workspaceId, object) : undefined;
    const id = object.id;
    delete object.id;
    delete object.workspaceId;
    delete object.cloneId;

    const createRow = async (tx: Parameters<typeof recheckModelWarehouse>[0]) => {
      if (type === "model") await recheckModelWarehouse(tx, workspaceId, object.warehouseId, inspectedWarehouse);
      return tx.configurationObject.create({ data: { id, workspaceId, config: object, type } });
    };
    const takenOver: string[] = [];
    const attachedNames: string[] = [];
    const created = await (["stream", "domain"].includes(type)
      ? writeClaimingDomains(this.prisma, workspace, type, object, createRow, {
          clientIp: clientIpOf(opts.req),
          takenOver,
          attachedNames,
        })
      : modelMutation(this.prisma, workspaceId, type, createRow));
    await provisionAfterSave(this.prisma, workspaceId, takenOver, attachedNames, provisioned);

    if (["destination", "service"].includes(type)) {
      const count = await this.prisma.configurationObject.count({
        where: { workspaceId, type: type, deleted: false },
      });

      if (count === 1) {
        withProductAnalytics(
          p =>
            p.track("workspace_activated", {
              ...objectAnalyticsProps(type, id, object),
              ...(incoming.cloneId ? { cloned: true } : {}),
            }),
          {
            user,
            workspace,
            req: opts.req,
          }
        );
      }
    }

    await trackTelemetryEvent("config-object-create", { objectType: type });
    // Emit regardless of caller (HTTP or MCP) so MCP-authored changes are tracked too.
    // The event carries the request origin (ui/api/cli/mcp) via withProductAnalytics.
    await withProductAnalytics(
      p =>
        p.track("create_object", {
          ...objectAnalyticsProps(type, id, object),
          ...(incoming.cloneId ? { cloned: true } : {}),
        }),
      { user, workspace, req: opts.req }
    );
    await configObjectAuditLog(user, workspaceId, created.id, type, "create", { newVersion: object }, opts.req);

    if (type === "stream" && isEEAvailable()) {
      // Provision the workspace's event-archive bucket on first stream. Server-side
      // so API/MCP/CLI stream creation triggers it too (this replaced a browser-only
      // eeRpc call in ConfigEditor). Best-effort: the hourly backup-retention-sync
      // job on ee-api is the backstop, so a failure must not fail stream creation.
      try {
        await rpc(`${getEeServerConnection().host}api/s3-init?workspaceId=${encodeURIComponent(workspaceId)}`, {
          method: "GET",
          headers: { "Content-Type": "application/json", ...serviceTokenHeaders() },
          // This await sits on the stream-creation response path; a hung
          // ee-api must degrade to the reconciler backstop, not stall the UI.
          signal: AbortSignal.timeout(5_000),
        });
      } catch (e) {
        log.atWarn().withCause(e).log(`Failed to provision backup bucket for workspace ${workspaceId}`);
      }
    }
    return { id: created.id };
  }

  /** Backs `config/[type]/[id].ts` PUT. */
  async update(
    user: SessionUser,
    workspaceId: string,
    type: string,
    id: string,
    patch: any,
    opts: { req?: NextApiRequest } = {}
  ): Promise<void> {
    const body = prepareZodObjectForDeserialization(patch);
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    this.assertKnownType(type);
    const workspace = requireDefined(
      await this.prisma.workspace.findFirst({ where: { id: workspaceId } }),
      `Workspace ${workspaceId} not found`
    );
    const configObjectType = getConfigObjectType(type);
    // Constrain by `type` so merge/inputFilter can't be applied to a different resource type.
    const object = await this.prisma.configurationObject.findFirst({
      where: { workspaceId, id, type, deleted: false },
    });
    if (!object) {
      throw new ApiError(`${type} with id ${id} does not exist`, { status: 404 });
    }
    // Snapshot before merge — `merge` may mutate `object.config` in place.
    const prevVersion = deepCopy(object.config);
    const merged = await configObjectType.merge(object.config, { ...body, id, workspaceId });
    const parsed = parseObject(type, merged);
    // JITSU-228: before inputFilter, for the same reason as in create — the
    // filter provisions the domain in ingress before we have decided whether
    // the caller may have it. Only a domain that is not already on the object
    // is refused.
    await assertCustomDomainsAllowed(user, workspace, type, parsed, prevVersion, opts.req);
    const provisioned = new Set<string>();
    const filtered = await configObjectType.inputFilter(parsed, "update", workspace, prevVersion, provisioned);
    const inspectedWarehouse =
      type === "model" ? await validateModelForSave(this.prisma, workspaceId, filtered) : undefined;
    delete filtered.id;
    delete filtered.workspaceId;
    const updateRow = async (tx: Parameters<typeof recheckModelWarehouse>[0]) => {
      await guardReverseDeliveryChanges(tx, workspaceId, id, type);
      if (type === "model") await recheckModelWarehouse(tx, workspaceId, filtered.warehouseId, inspectedWarehouse);
      if (type === "destination") {
        // merge() can mutate object.config, and another request may have updated
        // the destination since we read it. Compare the row under the lock.
        const current = await tx.configurationObject.findFirstOrThrow({
          where: { id, workspaceId, type, deleted: false },
        });
        if (
          ingestionDestinationError(filtered) &&
          (await tx.configurationObjectLink.count({
            where: {
              workspaceId,
              toId: id,
              deleted: false,
              OR: [{ type: { in: ["push", "sync"] } }, { type: null }],
            },
          })) > 0
        )
          throw ingestionDestinationError(filtered)!;
        if (
          eventDestinationError(filtered) &&
          (await tx.configurationObjectLink.count({
            where: { workspaceId, toId: id, deleted: false, from: { type: "stream" } },
          })) > 0
        ) {
          throw eventDestinationError(filtered)!;
        }
        if (
          !supportsWarehouseReader(filtered) ||
          filtered.destinationType !== (current.config as any).destinationType
        ) {
          await guardModelReferences(tx, workspaceId, id, type);
        }
      }
      await tx.configurationObject.update({
        where: { id, workspaceId, type, deleted: false },
        data: { config: filtered },
      });
    };
    const takenOver: string[] = [];
    const attachedNames: string[] = [];
    await (["stream", "domain"].includes(type)
      ? writeClaimingDomains(this.prisma, workspace, type, filtered, updateRow, {
          clientIp: clientIpOf(opts.req),
          takenOver,
          existing: prevVersion,
          existingId: id,
          attachedNames,
        })
      : modelMutation(this.prisma, workspaceId, type, updateRow));
    await provisionAfterSave(this.prisma, workspaceId, takenOver, attachedNames, provisioned);
    await trackTelemetryEvent("config-object-update", { objectType: type });
    // Emit for HTTP and MCP callers alike; origin (ui/api/cli/mcp) is stamped by withProductAnalytics.
    await withProductAnalytics(p => p.track("update_object", objectAnalyticsProps(type, id, filtered)), {
      user,
      workspace,
      req: opts.req,
    });
    await configObjectAuditLog(user, workspaceId, id, type, "update", { prevVersion, newVersion: filtered }, opts.req);
  }

  /** Backs `config/[type]/[id].ts` DELETE (soft delete). Returns the deleted object, or null. */
  async delete(
    user: SessionUser,
    workspaceId: string,
    type: string,
    id: string,
    opts: { strict?: boolean; cascade?: boolean; req?: NextApiRequest } = {}
  ): Promise<any | null> {
    await verifyAccessWithRole(user, workspaceId, "deleteEntities");
    this.assertKnownType(type);
    // Constrain by `type` so the onDelete hook and audit type match the actual object.
    const object = await this.prisma.configurationObject.findFirst({
      where: { workspaceId, id, type, deleted: false },
    });
    if (!object) {
      return null;
    }
    // Rollout flags gate use, not cleanup. Roles and live references still apply.
    const configObjectType = getConfigObjectType(type);
    await modelMutation(this.prisma, workspaceId, type, async tx => {
      await guardModelReferences(tx, workspaceId, id, type);
      if (configObjectType.onDelete) {
        await configObjectType.onDelete(object, { strict: opts.strict === true, cascade: opts.cascade === true });
      }
      await tx.configurationObject.update({ where: { id: object.id }, data: { deleted: true } });
    });
    await trackTelemetryEvent("config-object-delete", { objectType: type });
    // Emit for HTTP and MCP callers alike (origin is stamped by withProductAnalytics).
    // delete() doesn't otherwise load the workspace — fetch it only when telemetry is on
    // and we're going to emit, so name/slug reach the group traits.
    if (productTelemetryEnabled) {
      const workspace = await this.prisma.workspace.findFirst({ where: { id: workspaceId } });
      if (workspace) {
        await withProductAnalytics(p => p.track("delete_object", objectAnalyticsProps(type, id, object.config)), {
          user,
          workspace,
          req: opts.req,
        });
      }
    }
    await configObjectAuditLog(user, workspaceId, id, type, "delete", { prevVersion: object.config }, opts.req);
    return { ...((object.config as any) || {}), workspaceId, id, type };
  }

  // ─── Connections (links) ──────────────────────────────────────────────────

  /** Backs `config/link.ts` GET. Masks `functionsEnv` secrets for non-editors. */
  async listLinks(user: SessionUser, workspaceId: string): Promise<any[]> {
    const role = await verifyAccessWithRole(user, workspaceId, "readEntities");
    const links = await this.prisma.configurationObjectLink.findMany({
      where: { workspaceId, deleted: false },
      orderBy: { createdAt: "asc" },
    });
    if (!role.editEntities) {
      for (const link of links) {
        const functionsEnv = (link.data as any)?.["functionsEnv"];
        if (typeof functionsEnv === "object" && functionsEnv !== null) {
          for (const key in functionsEnv) {
            functionsEnv[key] = MASKED_SECRET;
          }
        }
      }
    }
    return omitDeletedList(links);
  }

  /**
   * Emit a connection_created / connection_deleted product event. Loads the workspace and both
   * endpoints only when product telemetry is on (Cloud), so self-hosted pays nothing. The `from`
   * endpoint is a stream (push) or a connector service (sync); `to` is always a destination.
   */
  private async emitConnectionEvent(
    user: SessionUser,
    workspaceId: string,
    req: NextApiRequest | undefined,
    event: "connection_created" | "connection_deleted",
    link: { id: string; fromId: string; toId: string; type?: string | null }
  ): Promise<void> {
    // Emit for HTTP and MCP callers alike; `req` (when present) only adds IP context.
    // Origin (ui/api/cli/mcp) is stamped by withProductAnalytics.
    if (!productTelemetryEnabled) {
      return;
    }
    const [workspace, from, to] = await Promise.all([
      this.prisma.workspace.findFirst({ where: { id: workspaceId } }),
      this.prisma.configurationObject.findFirst({ where: { workspaceId, id: link.fromId } }),
      this.prisma.configurationObject.findFirst({ where: { workspaceId, id: link.toId } }),
    ]);
    if (!workspace) {
      return;
    }
    const fromConfig = from?.config as any;
    const toConfig = to?.config as any;
    await withProductAnalytics(
      p =>
        p.track(event, {
          connectionId: link.id,
          connectionType: link.type ?? "push",
          fromId: link.fromId,
          toId: link.toId,
          ...(toConfig?.destinationType ? { destinationType: toConfig.destinationType } : {}),
          ...(from?.type === "service" && fromConfig?.package ? { connectorPackage: fromConfig.package } : {}),
        }),
      { user, workspace, req }
    );
  }

  /** Backs `config/link.ts` POST/PUT upsert. */
  async upsertLink(
    user: SessionUser,
    workspaceId: string,
    body: LinkUpsert,
    opts: { strict?: boolean; runSync?: boolean; req?: NextApiRequest } = {}
  ): Promise<{ id: string; created: boolean }> {
    const { id, toId, fromId, data = undefined, type = "push" } = body;
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    if (type === "reverse-sync") {
      throw new ApiError("Reverse sync execution is not available yet; models can be created and previewed", {
        status: 400,
      });
    }

    if (type === "sync" && data) {
      try {
        validateSyncSchedule(data);
      } catch (e: any) {
        throw new ApiError(e.message, { status: 400 });
      }
    }

    if (opts.strict) {
      await this.validateLinkData(workspaceId, type, toId, data);
    }

    const fromType = type === "sync" ? "service" : "stream";
    const existingLink =
      type === "push"
        ? await this.prisma.configurationObjectLink.findFirst({ where: { workspaceId, toId, fromId, deleted: false } })
        : id
        ? await this.prisma.configurationObjectLink.findFirst({ where: { workspaceId, id, deleted: false } })
        : undefined;

    if (!id && existingLink) {
      throw new ApiError(`Link from '${fromId}' to '${toId}' already exists`, { status: 400 });
    }
    if (existingLink?.type === "reverse-sync") {
      throw new ApiError("Use the Reverse ETL sync endpoint to change this connection", { status: 400 });
    }

    const co = this.prisma.configurationObject;
    if (!(await co.findFirst({ where: { workspaceId, type: fromType, id: fromId, deleted: false } }))) {
      throw new ApiError(`${fromType} object with id '${fromId}' not found in the workspace '${workspaceId}'`, {
        status: 400,
      });
    }
    if (!(await co.findFirst({ where: { workspaceId, type: "destination", id: toId, deleted: false } }))) {
      throw new ApiError(`Destination object with id '${toId}' not found in the workspace '${workspaceId}'`, {
        status: 400,
      });
    }

    // JITSU-228: refuse switching Identity Stitching on without the entitlement.
    await assertIdentityStitchingAllowed(user, workspaceId, data, existingLink?.data, opts.req);

    let createdOrUpdated: any;
    if (existingLink) {
      createdOrUpdated = await this.mutateEventLink(workspaceId, existingLink.toId, existingLink.type ?? "push", tx =>
        tx.configurationObjectLink.update({
          where: { id: existingLink.id },
          data: { data, deleted: false, workspaceId },
        })
      );
      await configObjectAuditLog(
        user,
        workspaceId,
        createdOrUpdated.id,
        "link",
        "update",
        { prevVersion: existingLink, newVersion: createdOrUpdated },
        opts.req
      );
    } else {
      createdOrUpdated = await this.mutateEventLink(workspaceId, toId, type, tx =>
        tx.configurationObjectLink.create({
          data: {
            id: `${workspaceId}-${fromId.substring(fromId.length - 4)}-${toId.substring(toId.length - 4)}-${randomId(
              6
            )}`,
            workspaceId,
            fromId,
            toId,
            data,
            type,
          },
        })
      );
      await configObjectAuditLog(
        user,
        workspaceId,
        createdOrUpdated.id,
        "link",
        "create",
        { newVersion: createdOrUpdated },
        opts.req
      );
      await this.emitConnectionEvent(user, workspaceId, opts.req, "connection_created", createdOrUpdated);
    }
    if (type === "sync" && opts.runSync && opts.req) {
      await scheduleSync({ req: opts.req, user, trigger: "manual", workspaceId, syncIdOrModel: createdOrUpdated.id });
    }
    return { id: createdOrUpdated.id, created: !existingLink };
  }

  /**
   * Update a connection (link) by its id. Unlike `upsertLink` (which resolves push links by
   * the from/to pair), this targets the exact row: it loads by `id` and rejects a `fromId`/
   * `toId` in the patch that doesn't match the existing link (moving a link = delete + create).
   * Only `data` is mutable here.
   */
  async updateLink(
    user: SessionUser,
    workspaceId: string,
    id: string,
    patch: { fromId?: string; toId?: string; type?: string; data?: any },
    opts: { req?: NextApiRequest } = {}
  ): Promise<{ id: string; updated: boolean }> {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    const existing = await this.prisma.configurationObjectLink.findFirst({
      where: { workspaceId, id, deleted: false },
    });
    if (!existing) {
      throw new ApiError(`connection with id ${id} does not exist`, { status: 404 });
    }
    if (patch.fromId && patch.fromId !== existing.fromId) {
      throw new ApiError(`fromId '${patch.fromId}' does not match connection ${id}`, { status: 400 });
    }
    if (patch.toId && patch.toId !== existing.toId) {
      throw new ApiError(`toId '${patch.toId}' does not match connection ${id}`, { status: 400 });
    }
    // A link's type is immutable (push↔sync changes the from/to semantics — that's a
    // delete + create). Reject a mismatched patch.type rather than validate against one
    // type and persist another.
    const type = existing.type ?? "push";
    if (type === "reverse-sync") {
      throw new ApiError("Use the Reverse ETL sync endpoint to change this connection", { status: 400 });
    }
    if (patch.type && patch.type !== type) {
      throw new ApiError(`connection ${id} is '${type}'; its type can't be changed to '${patch.type}'`, {
        status: 400,
      });
    }
    const data = patch.data !== undefined ? patch.data : existing.data;
    if (type === "sync" && data) {
      try {
        validateSyncSchedule(data);
      } catch (e: any) {
        throw new ApiError(e.message, { status: 400 });
      }
    }
    await this.validateLinkData(workspaceId, type, existing.toId, data);
    // JITSU-228: a connection that already has it keeps it; only turning it on is gated.
    await assertIdentityStitchingAllowed(user, workspaceId, data, existing.data, opts.req);
    const updated = await this.mutateEventLink(workspaceId, existing.toId, type, tx =>
      tx.configurationObjectLink.update({ where: { id: existing.id }, data: { data } })
    );
    await configObjectAuditLog(
      user,
      workspaceId,
      updated.id,
      "link",
      "update",
      { prevVersion: existing, newVersion: updated },
      opts.req
    );
    return { id: updated.id, updated: true };
  }

  /**
   * Check event credentials even without strict/options validation. Share the destination
   * mutation lock so creating a connection cannot race with removing its pixel ID.
   * Audit/telemetry and network calls stay outside this short transaction.
   */
  private async mutateEventLink<T>(
    workspaceId: string,
    toId: string,
    type: string,
    write: (db: Pick<PrismaClient, "configurationObjectLink">) => Promise<T>
  ): Promise<T> {
    return modelMutation(this.prisma, workspaceId, "destination", async tx => {
      const destination = await tx.configurationObject.findFirst({
        where: { workspaceId, id: toId, type: "destination", deleted: false },
      });
      if (!destination) throw new ApiError("Destination not found", { status: 400 });
      const error =
        ingestionDestinationError(destination.config) ??
        (type === "sync" ? undefined : eventDestinationError(destination.config));
      if (error) throw error;
      return write(tx);
    });
  }

  /** Validate connection `data` against the destination's connection options / sync schema. No-op if undefined. */
  private async validateLinkData(workspaceId: string, type: string, toId: string, data: any): Promise<void> {
    if (data === undefined) return;
    if (type === "sync") {
      const parseResult = SyncOptionsType.safeParse(data);
      if (!parseResult.success) {
        throw new ApiError(`Invalid sync options: ${describeValidationIssues(parseResult.error)}`, {
          status: 400,
          responseObject: { zodError: validationIssues(parseResult.error) },
        });
      }
      return;
    }
    const destination = await this.prisma.configurationObject.findFirst({
      where: { workspaceId, id: toId, type: "destination", deleted: false },
    });
    if (destination) {
      const destinationType = getCoreDestinationTypeNonStrict((destination.config as any)?.["destinationType"]);
      if (destinationType?.connectionOptions) {
        const parseResult = destinationType.connectionOptions.safeParse(data);
        if (!parseResult.success) {
          throw new ApiError(
            `Invalid connection options for ${
              (destination.config as any)?.["destinationType"]
            }: ${describeValidationIssues(parseResult.error)}`,
            { status: 400, responseObject: { zodError: validationIssues(parseResult.error) } }
          );
        }
      }
    }
  }

  /** Backs `config/link.ts` DELETE. Delete by `id`, or by `fromId`+`toId`. */
  async deleteLink(
    user: SessionUser,
    workspaceId: string,
    sel: LinkSelector,
    opts: { req?: NextApiRequest } = {}
  ): Promise<{ deleted: boolean }> {
    const { id, fromId, toId } = sel;
    await verifyAccessWithRole(user, workspaceId, "deleteEntities");
    if (
      await this.prisma.configurationObjectLink.count({
        where: {
          workspaceId,
          deleted: false,
          type: "reverse-sync",
          ...(id ? { id } : fromId && toId ? { fromId, toId } : { id: "" }),
        },
      })
    ) {
      throw new ApiError("Use the Reverse ETL sync endpoint to pause and delete this connection safely", {
        status: 400,
      });
    }
    if (id) {
      if (fromId || toId) {
        throw new ApiError("You can't specify 'fromId' or 'toId' with 'id'", { status: 400 });
      }
      // Read-then-update: prisma `update` throws when no row matches, so a missing id would
      // error instead of reporting deleted:false. Look it up first.
      const existing = await this.prisma.configurationObjectLink.findFirst({
        where: { workspaceId, id, deleted: false },
      });
      if (!existing) {
        return { deleted: false };
      }
      await this.prisma.configurationObjectLink.update({ where: { id: existing.id }, data: { deleted: true } });
      await configObjectAuditLog(user, workspaceId, existing.id, "link", "delete", { prevVersion: existing }, opts.req);
      await this.emitConnectionEvent(user, workspaceId, opts.req, "connection_deleted", existing);
      return { deleted: true };
    } else if (fromId && toId) {
      const updatedLinks = await this.prisma.configurationObjectLink.updateManyAndReturn({
        where: { workspaceId, toId, fromId, deleted: false },
        data: { deleted: true },
      });
      for (const updatedLink of updatedLinks) {
        await configObjectAuditLog(
          user,
          workspaceId,
          updatedLink.id,
          "link",
          "delete",
          { prevVersion: updatedLink },
          opts.req
        );
        await this.emitConnectionEvent(user, workspaceId, opts.req, "connection_deleted", updatedLink);
      }
      return { deleted: updatedLinks.length > 0 };
    }
    return { deleted: false };
  }
}
