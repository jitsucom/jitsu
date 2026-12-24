import { db } from "./db";
import { ConfigurationObject, ConfigurationObjectLink } from "@prisma/client";
import { CronExpressionParser, type CronFieldCollection } from "cron-parser";
import { LogFactory, randomId, requireDefined, rpc } from "juava";
import { getServerLog } from "./log";
import { getAppEndpoint } from "../domains";
import { NextApiRequest } from "next";
import { eeAuthHeadersOrServiceToken, getEeServerConnection, isEEAvailable } from "./ee";
import { SessionUser } from "../schema";
import { randomUUID } from "crypto";
import omit from "lodash/omit";
import { clickhouse } from "./clickhouse";
import { getServerEnv } from "./serverEnv";
import { assertConnectorImageAllowed } from "./connector-images";
import { ApiError } from "../shared/errors";

const serverEnv = getServerEnv();

const log = getServerLog("sync-scheduler");

export type ScheduleSyncError = { ok: false; error: string; [key: string]: any };
export type ScheduleSyncSuccess = { ok: true; taskId: string; [key: string]: any };
export type ScheduleSyncResult = ScheduleSyncError | ScheduleSyncSuccess;

export const syncError = (
  log: LogFactory,
  message: string,
  error: any,
  mask: boolean = false,
  ...privateArgs: any[]
): ScheduleSyncError => {
  const errorId = randomId(8);
  const publicMessage = mask
    ? `Internal server error. Please contact support. Error ID: ${errorId}`
    : `${message}. Error ${errorId}: ${error}.`;
  log
    .atError()
    .withCause(error)
    .log(message, `Error ID: ${errorId}`, ...privateArgs);
  return {
    ok: false,
    error: publicMessage,
  };
};

async function dbLog({
  taskId,
  syncId,
  message,
  level,
}: {
  taskId: string;
  message: string;
  syncId: string;
  level: string;
}) {
  //log.at(level).log(`Task ${taskId} sync ${syncId}: ${message}`);
  await clickhouse.insert({
    table: "task_log",
    format: "JSON",
    clickhouse_settings: {
      async_insert_busy_timeout_ms: 1000,
      async_insert: 1,
      wait_for_async_insert: 0,
    },
    values: {
      timestamp: new Date().getTime(),
      logger: "sync",
      task_id: taskId,
      sync_id: syncId,
      message,
      level,
    },
  });
}

async function createOrUpdateTask({
  taskId,
  syncId,
  status,
  startedBy,
  description,
  pkg = "jitsu",
  version = "0.0.1",
}: {
  taskId: string;
  syncId: string;
  status: string;
  startedBy: any;
  description: string;
  pkg?: string;
  version?: string;
}) {
  const taskData = {
    sync_id: syncId,
    task_id: taskId,
    status,
    started_at: new Date(),
    updated_at: new Date(),
    started_by: startedBy,
    description,
    package: pkg,
    version: version,
  };
  await db.prisma().source_task.upsert({
    where: { task_id: taskId },
    create: taskData,
    update: omit(taskData, "task_id"),
  });
}

export async function checkQuota(opts: {
  user?: SessionUser;
  req: NextApiRequest;
  trigger: "manual" | "scheduled";
  workspaceId: string;
  syncId: string;
  package: string;
  version: string;
  startedBy: any;
  // Optional caller-supplied taskId. Used by the autonomous CronJob path's
  // quota-check init container so the SKIPPED row in source_task uses the
  // pod's actual task id instead of a freshly-generated UUID.
  taskId?: string;
}): Promise<ScheduleSyncError | undefined> {
  try {
    const { host } = getEeServerConnection();
    const quotaCheck = `${host}api/quotas/sync`;
    // Forward the Firebase cookie only when the inbound caller was actually
    // authenticated by Firebase (`user.authType === "firebase"`). API-key
    // / OIDC / scheduler callers go through the service token regardless of
    // any cookie they might have attached — see eeAuthHeadersOrServiceToken.
    const authHeaders = eeAuthHeadersOrServiceToken(opts.req, opts.user);
    const quotaCheckResult = await rpc(quotaCheck, {
      method: "GET",
      query: { workspaceId: opts.workspaceId, trigger: opts.trigger }, //db is created, so the slug won't be really used
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
    });
    if (!quotaCheckResult.ok) {
      if (!opts.user) {
        const taskId = opts.taskId ?? randomUUID();
        // An audit write failure must never turn a known denial into admission.
        try {
          await createOrUpdateTask({
            taskId,
            syncId: opts.syncId,
            status: "SKIPPED",
            startedBy: opts.startedBy,
            description: `Quota exceeded: ${quotaCheckResult.error}`,
            pkg: opts.package,
            version: opts.version,
          });
          await dbLog({
            taskId,
            syncId: opts.syncId,
            message: `Quota exceeded: ${quotaCheckResult.error}`,
            level: "ERROR",
          });
        } catch (e) {
          log.atError().withCause(e).log("Could not record skipped Sync", opts.syncId);
        }
      }
      return {
        ok: false,
        error: `Quota exceeded: ${quotaCheckResult.error}`,
        errorType: "quota_exceeded",
      };
    }
  } catch (e) {
    log.atError().withCause(e).log("Error checking quota");
    //ignore this error and proceed with the run. If billing server is down, we don't want to spoil the user experience
  }
}

export type SyncDatabaseModel = ConfigurationObjectLink & { from: ConfigurationObject; to: ConfigurationObject };

export async function getSyncById(syncId: string, workspaceId: string): Promise<SyncDatabaseModel | undefined> {
  return (
    (await db.prisma().configurationObjectLink.findFirst({
      where: {
        id: syncId,
        workspaceId: workspaceId,
        deleted: false,
        type: "sync",
        workspace: { deleted: false },
        from: { deleted: false, workspaceId: workspaceId },
        to: { deleted: false, workspaceId: workspaceId },
      },
      include: {
        from: true,
        to: true,
      },
    })) || undefined
  );
}

export async function scheduleSync({
  workspaceId,
  syncIdOrModel,
  user,
  trigger = "manual",
  req,
  fullSync,
  ignoreRunning,
  taskId,
}: {
  workspaceId: string;
  syncIdOrModel: string | SyncDatabaseModel;
  trigger?: "manual" | "scheduled";
  user?: SessionUser;
  req: NextApiRequest;
  fullSync?: boolean;
  ignoreRunning?: boolean;
  taskId?: string;
}): Promise<ScheduleSyncResult> {
  const syncAuthKey = serverEnv.SYNCCTL_AUTH_KEY ?? "";
  taskId = taskId || randomUUID();
  const syncURL = requireDefined(
    serverEnv.SYNCCTL_URL,
    `env SYNCCTL_URL is not set. Sync Controller is required to run sources`
  );
  const startedBy =
    trigger === "manual" ? (user ? { trigger: "manual", ...user } : { trigger: "manual" }) : { trigger: "scheduled" };
  const authHeaders: any = {};
  if (syncAuthKey) {
    authHeaders["Authorization"] = `Bearer ${syncAuthKey}`;
  }
  try {
    log
      .atInfo()
      .log(
        `scheduleSync entry: syncId=${
          typeof syncIdOrModel === "string" ? syncIdOrModel : (syncIdOrModel as any)?.id
        } workspaceId=${workspaceId} trigger=${trigger} taskId=${taskId} fullSync=${!!fullSync} ignoreRunning=${!!ignoreRunning}`
      );
    const appBase = getAppEndpoint(req).baseUrl;
    const sync = typeof syncIdOrModel === "string" ? await getSyncById(syncIdOrModel, workspaceId) : syncIdOrModel;
    if (!sync) {
      log.atWarn().log(`scheduleSync: sync ${syncIdOrModel} not found (workspace ${workspaceId})`);
      return {
        ok: false,
        error: `Sync ${syncIdOrModel} not found`,
      };
    }
    const service = sync.from;
    if (!service) {
      log.atWarn().log(`scheduleSync: sync ${sync.id} has no service (from); aborting`);
      return {
        ok: false,
        error: `Service ${sync.from} not found`,
      };
    }
    const serviceConfig = service.config as any;
    // Reject before cancelling a running task, checking quota or clearing full-sync state.
    assertConnectorImageAllowed(serviceConfig);
    if (isEEAvailable()) {
      const checkResult = await checkQuota({
        user,
        req,
        trigger,
        workspaceId,
        syncId: sync.id,
        package: serviceConfig.package,
        version: serviceConfig.version,
        startedBy,
      });
      if (checkResult) {
        return checkResult;
      }
    }
    // Manual triggers still admission-gate on a pre-existing RUNNING row to
    // avoid double-starting a sync (the scheduled bearer path skips this
    // because syncctl handles the already-running case itself).
    if (trigger === "manual") {
      const running = await db.prisma().source_task.findFirst({
        where: {
          sync_id: syncIdOrModel as string,
          status: "RUNNING",
        },
      });

      if (running) {
        if (ignoreRunning) {
          // Cancel the stale/in-flight task row before proceeding — otherwise
          // the next manual run without ignoreRunning sees the same RUNNING
          // row and rejects with "Sync is already running" until the 1h
          // stale-task sweep eventually closes it.
          await db.prisma().source_task.update({
            where: { task_id: running.task_id },
            data: { status: "CANCELLED", updated_at: new Date() },
          });
        } else {
          return {
            ok: false,
            error: `Sync is already running`,
            runningTask: {
              taskId: running.task_id,
              status: `${appBase}/api/${workspaceId}/sources/tasks?taskId=${running.task_id}&syncId=${syncIdOrModel}`,
              logs: `${appBase}/api/${workspaceId}/sources/logs?taskId=${running.task_id}&syncId=${syncIdOrModel}`,
            },
          };
        }
      }
    }

    // fullSync: console still purges saved state directly. Syncctl's
    // load-catalog-state init reads source_state from the DB; deleting here
    // makes the next read start fresh without needing a new syncctl param.
    if (fullSync) {
      await db.prisma().source_state.deleteMany({
        where: { sync_id: sync.id },
      });
    }

    // The repo export keys each entry's updatedAt off max(link, source,
    // destination) (see exportSyncs in admin/export). Match that here so the
    // parity wait in syncctl doesn't pass against a stale snapshot when only
    // the source or destination config was edited (the link row's own
    // updatedAt wouldn't have moved).
    const repoUpdatedAt = new Date(
      Math.max(sync.updatedAt.getTime(), sync.from.updatedAt.getTime(), sync.to.updatedAt.getTime())
    ).toISOString();

    // Thin proxy: post to syncctl /read with just enough query params for it
    // to look up the SyncEntry from its repository (syncId + updatedAt for
    // parity wait). syncctl runs oauth-refresh + load-catalog-state + the
    // optional discover init container as part of the Pod itself — console
    // no longer touches OAuth creds, catalog DB, or stream selection.
    const res = await rpc(syncURL + "/read", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      query: {
        syncId: sync.id,
        updatedAt: repoUpdatedAt,
        taskId,
        fullSync: fullSync ? "true" : "false",
        startedBy: JSON.stringify(startedBy),
        ...(serverEnv.DEBUG_SYNCS ? { debug: "true" } : {}),
      },
    });

    if (!res.ok) {
      log
        .atWarn()
        .log(
          `scheduleSync: syncctl RPC returned not-ok for sync=${sync.id} task=${taskId}: ${
            res.error ?? "unknown error"
          }`
        );
      return { ok: false, error: res.error ?? "unknown error", taskId };
    }
    if (trigger === "manual") {
      await createOrUpdateTask({
        taskId,
        syncId: sync.id,
        startedBy,
        status: "RUNNING",
        description: "Started",
        pkg: serviceConfig.package,
        version: serviceConfig.version,
      });
    }
    return {
      ok: true,
      taskId,
      status: `${appBase}/api/${workspaceId}/sources/tasks?taskId=${taskId}&syncId=${syncIdOrModel}`,
      logs: `${appBase}/api/${workspaceId}/sources/logs?taskId=${taskId}&syncId=${syncIdOrModel}`,
    };
  } catch (e: any) {
    if (e instanceof ApiError) throw e;
    return syncError(log, `Error running sync`, e, false, `sync: ${syncIdOrModel} workspace: ${workspaceId}`);
  }
}

/**
 * Validate sync.data.schedule (5-field cron expression) and sync.data.timezone
 * (IANA tz name) before persisting a sync. Throws an Error with a user-facing
 * message on invalid input.
 *
 * Used by the link.ts POST/PUT handler. Previously the GCS scheduler API
 * implicitly rejected invalid schedules at write time; with the move to
 * syncctl-managed CronJobs, k8s rejects them later (in syncctl reconcile
 * logs) with no API feedback to the user. This restores the synchronous
 * write-time check.
 *
 * Empty/missing schedule means "manual-only sync" — not an error.
 */
export function validateSyncSchedule(
  data: { schedule?: string; timezone?: string } | undefined | null,
  minimumMinutes = 0
): void {
  if (!data) return;
  const schedule = data.schedule?.trim();
  if (!schedule) return; // manual-only sync, no schedule to validate

  const tz = data.timezone?.trim() || "Etc/UTC";
  // Validate IANA tz name first so the error message is targeted; cron-parser
  // would otherwise just throw "Invalid timezone" without saying which one.
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`Invalid timezone "${tz}". Use an IANA tz name like "America/New_York" or "Etc/UTC".`);
  }

  let fields: CronFieldCollection;
  try {
    // cron-parser accepts a numeric prefix in malformed steps like */12-18.
    // Kubernetes requires the entire step to be a positive integer.
    for (const item of schedule.split(/[\s,]+/)) {
      const slash = item.indexOf("/");
      if (slash < 0) continue;
      // Match the 64-bit Kubernetes parser without rounding through a JS number.
      const step = item.slice(slash + 1).replace(/^0+/, "");
      const maxStep = "9223372036854775807";
      if (!/^\d+$/.test(step) || step.length > maxStep.length || (step.length === maxStep.length && step > maxStep)) {
        throw new Error("Cron steps must be positive integers up to " + maxStep + ".");
      }
    }
    // Kubernetes treats */1 and ?/1 as wildcards when it combines the
    // day-of-month and weekday fields. cron-parser otherwise treats them as lists.
    const normalized = schedule.replace(/([*?])\/0*1(?=,|\s|$)/g, "$1");
    const parts = normalized.split(/\s+/);
    if (minimumMinutes > 0 && parts.length === 5) {
      // Kubernetes stops weekday steps at Saturday. cron-parser also includes
      // 7 (Sunday), so e.g. MON/2 would spuriously run on Sunday.
      parts[4] = parts[4].replace(/(^|,)(0*[0-6]|sun|mon|tue|wed|thu|fri|sat)\/(\d+)(?=,|$)/gi, "$1$2-6/$3");
      // A wildcard anywhere in a day list sets Kubernetes' wildcard bit.
      // Check the other entries independently before collapsing the list.
      for (const i of [2, 4]) {
        const entries = parts[i].split(",");
        const rest = entries.filter(entry => entry !== "*" && entry !== "?");
        if (entries.length > 1 && rest.length < entries.length) {
          if (rest.includes("")) throw new Error("Empty cron list item");
          if (rest.length) {
            const check = ["0", "0", "*", "*", "*"];
            check[i] = rest.join(",");
            CronExpressionParser.parse(check.join(" "), { tz });
          }
          parts[i] = "*";
        }
      }
    }
    fields = CronExpressionParser.parse(parts.join(" "), { tz }).fields;
  } catch (e: any) {
    throw new Error(`Invalid cron schedule "${schedule}": ${e?.message || e}`);
  }
  if (minimumMinutes <= 0) return;
  if (!schedule.startsWith("@") && schedule.split(/\s+/).length !== 5) {
    throw new Error("Use a five-field cron schedule.");
  }
  if (runsTooOften(fields, minimumMinutes)) {
    throw new Error(`Syncs must be scheduled at least ${minimumMinutes} minutes apart for this workspace.`);
  }
}

// Measure nominal wall-clock minutes like the UI presets (a daily job is
// daily even across DST). The same set of times occurs on every matching
// date. Checking just the next two runs would miss uneven lists and steps.
function runsTooOften(fields: CronFieldCollection, minimum: number): boolean {
  let first = -1;
  let last = -1;
  // Overlapping entries like 0,*/12 can yield two zeroes in cron-parser.
  // Kubernetes schedules a single run at each distinct wall-clock time.
  const hours = new Set(fields.hour.values);
  const minutes = new Set(fields.minute.values);
  for (const hour of hours) {
    for (const minute of minutes) {
      const slot = hour * 60 + minute;
      if (last >= 0 && slot - last < minimum) return true;
      if (first < 0) first = slot;
      last = slot;
    }
  }
  if (1440 + first - last >= minimum) return false;

  // Only a possible cross-midnight violation needs calendar checks. The
  // Gregorian calendar repeats after 400 years. Include the wrap to the
  // next cycle so sparse monthly and weekly schedules are checked exactly.
  const { dayOfMonth, dayOfWeek, month } = fields;
  const restrictedDays = !dayOfMonth.isWildcard && !dayOfWeek.isWildcard;
  const months = new Set<number>(month.values);
  const dates = new Set(dayOfMonth.values.map(Number));
  const weekdays = new Set(dayOfWeek.values.map(Number));
  const date = new Date(Date.UTC(2000, 0, 1));
  const cycle = 146097;
  let firstDay = -1;
  let previous = -1;
  for (let day = 0; day < cycle; day++, date.setUTCDate(date.getUTCDate() + 1)) {
    if (!months.has(date.getUTCMonth() + 1)) continue;
    const dom = dates.has(date.getUTCDate());
    const dow = weekdays.has(date.getUTCDay());
    if (!(restrictedDays ? dom || dow : dom && dow)) continue;
    if (previous >= 0 && (day - previous) * 1440 + first - last < minimum) return true;
    if (firstDay < 0) firstDay = day;
    previous = day;
  }
  return firstDay >= 0 && (cycle + firstDay - previous) * 1440 + first - last < minimum;
}
