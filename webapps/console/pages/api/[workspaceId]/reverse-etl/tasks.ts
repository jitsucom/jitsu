import { z } from "zod";
import { createRoute, verifyAccessWithRole } from "../../../../lib/api";
import { db } from "../../../../lib/server/db";
import { ReverseTask } from "../../../../lib/reverse-etl";
import { reverseLogs, reverseTasks } from "../../../../lib/server/reverse-syncs";
import { reverseWorkspaceIdNote } from "../../../../lib/openapi/notes";

export const route = createRoute()
  .GET({
    auth: true,
    summary: "List Reverse ETL runs",
    description:
      "Lists the runs (tasks) of the workspace's Reverse ETL syncs, newest first, at most 100. " +
      "Narrow the list with `syncId` and `status`. `from` and `to` are in the request schema, but they cannot be used at the moment: " +
      "any value is rejected and the call fails with 500, so leave them out and filter on each run's `started_at` yourself. " +
      "`status` can be `COMPLETE` (this also matches runs stored as `SUCCESS`), `PENDING` (also matches `WAITING`), `RUNNING`, `RESUMED`, `FAILED`, `CANCELLED` or `SKIPPED`. " +
      "A `syncId` that matches no sync gives an empty list, not an error. " +
      "With `taskId`, `logs` holds that run's log lines; without it, `logs` is empty. A run has a `trigger` (`manual`, `scheduled` or `recovery`, or `null` if it was not recorded) " +
      "and `stats` (delivery counts, or `null` if the run recorded none). " +
      reverseWorkspaceIdNote,
    tags: ["reverse-sync"],
    errorResponses: {
      500: "Internal server error. Any value for `from` or `to` is rejected with this status; leave both out.",
    },
    resultExample: {
      tasks: [
        {
          task_id: "retl-run-8a1c2e",
          sync_id: "retl-24654eb0d2e27f84905d2beef1dddcd6",
          status: "COMPLETE",
          started_at: "2026-12-09T08:00:00.000Z",
          updated_at: "2026-12-09T08:02:11.000Z",
          description: null,
          error: null,
          latestLogLevel: "INFO",
          canRefresh: false,
          checksStopped: false,
          trigger: "manual",
          stats: null,
        },
      ],
      logs: [],
    },
    query: z.object({
      workspaceId: z.string(),
      syncId: z.string().optional(),
      taskId: z.string().optional(),
      status: z
        .enum(["COMPLETE", "PENDING", "SUCCESS", "FAILED", "RUNNING", "WAITING", "RESUMED", "CANCELLED", "SKIPPED"])
        .optional(),
      from: z.string().datetime().optional(),
      to: z.string().datetime().optional(),
    }),
    result: z.object({
      tasks: z.array(ReverseTask),
      logs: z.array(
        z.object({
          id: z.string(),
          timestamp: z.coerce.date(),
          level: z.string(),
          message: z.string(),
        })
      ),
    }),
  })
  .handler(async ({ user, query: { workspaceId, ...filter }, res }) => {
    await verifyAccessWithRole(user, workspaceId, "readEntities");
    res.setHeader("Cache-Control", "no-store");
    const { taskId } = filter;
    const tasks = await reverseTasks(db.prisma(), workspaceId, filter);
    const logs = taskId && tasks.length ? await reverseLogs(db.prisma(), workspaceId, tasks[0].sync_id, taskId) : [];
    return { tasks, logs };
  });
export default route.toNextApiHandler();
