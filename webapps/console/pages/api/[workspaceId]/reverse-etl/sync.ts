import { z } from "zod";
import { createRoute, verifyAccessWithRole } from "../../../../lib/api";
import { db } from "../../../../lib/server/db";
import { ReverseSyncSettings, ReverseSyncInput } from "../../../../lib/reverse-etl";
import { updateReverseSync, deleteReverseSync, reverseTasks } from "../../../../lib/server/reverse-syncs";
import { provisionRetlBucketForSync } from "../../../../lib/server/reverse-retention";
import { readReverseSync } from "../../../../lib/server/reverse-sync-export";
import { getServerEnv } from "../../../../lib/server/serverEnv";
import { ApiError } from "../../../../lib/shared/errors";
import { configObjectAuditLog } from "../../../../lib/server/audit-log";
import { requestReverseController } from "../../../../lib/server/reverse-controller";
import { getServerLog } from "../../../../lib/server/log";
import { reverseWorkspaceIdNote } from "../../../../lib/openapi/notes";

const query = z.object({ workspaceId: z.string(), syncId: z.string() });
export const route = createRoute()
  .PUT({
    auth: true,
    mutates: true,
    summary: "Update a Reverse ETL sync",
    description:
      "Changes a saved sync. `syncId` (query) is the `id` returned when the sync was created or listed. " +
      "Send either settings alone (`name`, `schedule`, `timezone` and `disabled`, any of them) or a full `{ fromId, toId, data }` like the create body. " +
      reverseWorkspaceIdNote +
      "\n\n" +
      '- `{ "disabled": true }` pauses the sync and `{ "disabled": false }` enables it again. A pause is the one change that skips the checks ' +
      "that Reverse ETL is enabled and that the schedule is valid.\n" +
      "- Once a sync has run, its delivery settings are locked: changing the model, the destination, or anything in `data` except " +
      "`name`, `schedule`, `timezone`, `disabled` and `checkpointEvery` is refused with 409. Those five stay editable.\n" +
      "- `schedule` and `timezone` follow the same rules as when creating a sync.",
    tags: ["reverse-sync"],
    query,
    body: z.union([ReverseSyncInput, ReverseSyncSettings]),
    bodyExample: { schedule: "0 2 * * *", timezone: "Asia/Kolkata", disabled: false },
    result: z.object({ id: z.string() }),
    resultExample: { id: "retl-24654eb0d2e27f84905d2beef1dddcd6" },
    errorResponses: {
      404: "The sync does not exist in this workspace, or was deleted.",
      409: "Conflict: the sync has already run and the body changes its delivery settings, the model or destination is not in this workspace, or the schedule or timezone cannot be used.",
    },
  })
  .handler(async ({ user, query: { workspaceId, syncId }, body, req }) => {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    const result = await updateReverseSync(db.prisma(), workspaceId, syncId, body);
    await provisionRetlBucketForSync(db.prisma(), workspaceId, syncId);
    await configObjectAuditLog(user, workspaceId, syncId, "link", "update", { newVersion: body }, req);
    return result;
  })
  .DELETE({
    auth: true,
    mutates: true,
    summary: "Delete a Reverse ETL sync",
    description:
      "Deletes a sync. It must be paused first (`disabled: true`, see *Update a Reverse ETL sync*), and none of its runs may be running, " +
      "waiting or pending: cancel those first. The model and the destination are not deleted. This needs the permission to delete entities. " +
      reverseWorkspaceIdNote,
    tags: ["reverse-sync"],
    query,
    result: z.object({ id: z.string() }),
    resultExample: { id: "retl-24654eb0d2e27f84905d2beef1dddcd6" },
    errorResponses: {
      404: "The sync does not exist in this workspace, or was already deleted.",
      409: "Conflict: the sync is not paused, or it still has a run that is running, waiting or pending.",
    },
  })
  .handler(async ({ user, query: { workspaceId, syncId }, req }) => {
    await verifyAccessWithRole(user, workspaceId, "deleteEntities");
    const result = await deleteReverseSync(db.prisma(), workspaceId, syncId);
    await configObjectAuditLog(user, workspaceId, syncId, "link", "delete", {}, req);
    return result;
  })
  .POST({
    auth: true,
    mutates: true,
    summary: "Run, cancel or refresh a Reverse ETL sync",
    description:
      "Controls the runs of one sync (`syncId`, query). The body picks the action. " +
      reverseWorkspaceIdNote +
      "\n\n" +
      '- `{ "action": "run" }` starts a run now, outside the schedule. The sync must be enabled, and its model and destination must still exist. ' +
      "Only one run can be extracting or submitting at a time, so a second `run` while one is active is refused with 409. " +
      'The call returns as soon as the sync controller has created the runner, with the new run\'s `taskId` and `status: "started"`; ' +
      "the run only appears in *List Reverse ETL runs* once the runner has started, so a lookup right after can come back empty. " +
      "A run that cannot start can still be listed, as `FAILED`, with an `error` that says why (for example that the runner stopped before completing submission, or could not acquire the sync's lease).\n" +
      '- `{ "action": "cancel", "taskId": "…" }` asks to stop a run that is running, waiting or pending. Any other run is refused with 409.\n' +
      '- `{ "action": "refresh", "taskId": "…" }` asks the sync controller to re-check a saved run that is pending, waiting, failed or cancelled ' +
      "(the run's `canRefresh` is `true`). Any other run is refused with 409.\n\n" +
      "These actions need the permission to edit entities. A 503 does not prove that nothing started: the request can reach the sync controller " +
      "and the answer be lost, so look at the run list before sending `run` again.",
    tags: ["reverse-sync"],
    query,
    bodyExample: { action: "run" },
    resultExample: { status: "started", taskId: "retl-run-8a1c2e" },
    errorResponses: {
      409: "Conflict: the sync is paused or its model or destination was deleted, the sync's settings do not allow a run (for example a webhook sync on Jitsu Cloud with a storage duration of 0), another run is still extracting or submitting, or the run named by `taskId` is not in a state that allows `cancel` or `refresh`.",
      503: "The sync controller is not configured, rejected the request, or could not be reached. The run may still have started.",
    },
    body: z.discriminatedUnion("action", [
      z.object({ action: z.literal("run") }).strict(),
      z.object({ action: z.literal("cancel"), taskId: z.string() }).strict(),
      z.object({ action: z.literal("refresh"), taskId: z.string() }).strict(),
    ]),
    result: z.object({ status: z.string(), taskId: z.string().optional() }),
  })
  .handler(async ({ user, query: { workspaceId, syncId }, body, req, res }) => {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    res.setHeader("Cache-Control", "no-store");
    const prisma = db.prisma();
    if (body.action !== "run") {
      const tasks = await reverseTasks(prisma, workspaceId, { syncId, taskId: body.taskId });
      if (
        !tasks.length ||
        (body.action === "refresh"
          ? !tasks[0].canRefresh
          : !["RUNNING", "WAITING", "PENDING"].includes(tasks[0].status))
      )
        throw new ApiError(
          body.action === "refresh" ? "No saved run available for a status refresh" : "No active attempt to cancel",
          { status: 409 }
        );
    }
    const config =
      body.action !== "cancel"
        ? await readReverseSync(
            prisma,
            syncId,
            workspaceId,
            body.action === "refresh" ? { refreshTaskId: body.taskId } : {}
          )
        : undefined;
    if (body.action !== "cancel" && !config)
      throw new ApiError(
        body.action === "refresh"
          ? "Saved run is unavailable or its configuration has changed"
          : "Enable the sync before running it",
        { status: 409 }
      );
    if (body.action === "run") {
      if (!config) throw new ApiError("Enable the sync before running it", { status: 409 });
      if (await prisma.source_task.count({ where: { sync_id: syncId, status: "RUNNING" } }))
        throw new ApiError("This sync is still extracting or submitting uploads", { status: 409 });
    }
    const env = getServerEnv();
    if (!env.SYNCCTL_URL) throw new ApiError("Sync controller is not configured", { status: 503 });
    let result;
    try {
      result = await requestReverseController({
        baseUrl: env.SYNCCTL_URL,
        token: env.SYNCCTL_AUTH_KEY,
        action: body.action,
        query: {
          kind: "reverse",
          workspaceId,
          syncId,
          ...(config ? { updatedAt: config.updatedAt } : {}),
          ...(body.action !== "run" ? { taskId: body.taskId } : {}),
        },
      });
    } catch (error) {
      if (error instanceof ApiError) {
        getServerLog("reverse-controller").atError().log(`${body.action} failed for sync ${syncId}: ${error.message}`);
        throw error;
      }
      throw new ApiError(
        "Sync controller request could not be prepared. Ask your administrator to check SYNCCTL_URL.",
        { status: 503 }
      );
    }
    await configObjectAuditLog(
      user,
      workspaceId,
      syncId,
      "link",
      "update",
      { newVersion: { action: body.action, taskId: result.taskId } },
      req
    );
    return {
      status:
        body.action === "run"
          ? "started"
          : body.action === "refresh"
          ? "status refresh requested"
          : "cancellation requested",
      ...(result.taskId ? { taskId: result.taskId } : {}),
    };
  });
export default route.toNextApiHandler();
