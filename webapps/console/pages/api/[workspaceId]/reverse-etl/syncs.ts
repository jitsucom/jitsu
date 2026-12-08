import { z } from "zod";
import { createRoute, verifyAccessWithRole } from "../../../../lib/api";
import { db } from "../../../../lib/server/db";
import { ReverseSyncInput, ReverseSyncView } from "../../../../lib/reverse-etl";
import { createReverseSync, listReverseSyncs } from "../../../../lib/server/reverse-syncs";
import { provisionRetlBucketForSync } from "../../../../lib/server/reverse-retention";
import { configObjectAuditLog } from "../../../../lib/server/audit-log";

const query = z.object({ workspaceId: z.string() });
export const route = createRoute()
  .GET({
    auth: true,
    summary: "List Reverse ETL syncs",
    description:
      "Lists the Reverse ETL syncs of the workspace. A sync reads the rows of a model (`fromId`) and delivers them to a destination (`toId`). " +
      "Each item carries the saved options, the model and destination names, and the latest run.",
    tags: ["reverse-sync"],
    query,
    result: z.array(ReverseSyncView),
  })
  .handler(async ({ user, query: { workspaceId }, res }) => {
    await verifyAccessWithRole(user, workspaceId, "readEntities");
    res.setHeader("Cache-Control", "no-store");
    return listReverseSyncs(db.prisma(), workspaceId);
  })
  .POST({
    auth: true,
    mutates: true,
    summary: "Create a Reverse ETL sync",
    description:
      "Creates a sync from a model to a destination. Create the model (`POST /api/{workspaceId}/config/model`) and the destination " +
      "(`POST /api/{workspaceId}/config/destination`) first; `fromId` and `toId` are their ids. Reverse ETL must be enabled for the workspace.\n\n" +
      "- `requestId` must be a new UUID. It makes a retry after a network error safe: sending the same `requestId` with the same body again " +
      "returns the same sync and creates nothing. This holds only while the sync still exists with the same saved settings; " +
      "after it is edited (for example enabled or rescheduled) or deleted, the same `requestId` is rejected with 409, " +
      "and so is the same `requestId` with a different body.\n" +
      "- `data.schedule` is a five-field cron expression or one of `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. " +
      "`data.timezone` is an IANA timezone name and defaults to UTC. An invalid schedule or timezone is rejected with 409. " +
      "Omit the schedule for a sync that only runs on demand, and send `data.disabled: true` to create the sync paused.\n" +
      '- Webhook destinations: use `stream: "rows"` and `mode: "upsert"`, set `streamOptions.deliveryAttested: true` ' +
      "(delivery is at-least-once), and give each sync its own destination; a destination already used by a sync cannot be reused. " +
      "The webhook destination's `method` must be `POST` (its default); any other method is rejected with 409. " +
      "An `http://` destination URL also needs `streamOptions.allowInsecureHttp: true`.\n" +
      '- Webhook `data.mapping` is the identity over the model columns: list each column to send as `"column": "column"` ' +
      "(rename columns in the model SQL), include every primary-key column, use at most 200 columns, " +
      "and name them with letters, digits and underscores, starting with a letter or underscore. An empty mapping is rejected.",
    tags: ["reverse-sync"],
    query,
    body: z.object({ requestId: z.string().uuid(), sync: ReverseSyncInput }).strict(),
    bodyExample: {
      requestId: "3f1c7d0e-5b8a-4f0e-9a52-6d9d3c1b7a10",
      sync: {
        fromId: "orders-model",
        toId: "orders-webhook",
        data: {
          name: "orders-to-webhook",
          stream: "rows",
          mode: "upsert",
          mapping: { id: "id", status: "status", amount: "amount" },
          streamOptions: { recordsPerRequest: 50, concurrency: 2, deliveryAttested: true },
          schedule: "0 * * * *",
          timezone: "Asia/Kolkata",
          disabled: true,
        },
      },
    },
    result: z.object({ id: z.string() }),
    resultExample: { id: "retl-24654eb0d2e27f84905d2beef1dddcd6" },
    errorResponses: {
      409: "Conflict: the model or destination is not in this workspace, the destination already serves another sync, the settings fail the destination's checks (mapping, webhook method or options, schedule, timezone), or the requestId was already used with different settings",
    },
  })
  .handler(async ({ user, query: { workspaceId }, body, req, res }) => {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    res.setHeader("Cache-Control", "no-store");
    const result = await createReverseSync(db.prisma(), workspaceId, body.requestId, body.sync);
    await provisionRetlBucketForSync(db.prisma(), workspaceId, result.id);
    await configObjectAuditLog(
      user,
      workspaceId,
      result.id,
      "link",
      "create",
      { newVersion: { type: "reverse-sync" } },
      req
    );
    return result;
  });
export default route.toNextApiHandler();
