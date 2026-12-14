import { z } from "zod";
import { createRoute, verifyAccessWithRole } from "../../../../lib/api";
import { db } from "../../../../lib/server/db";
import { ReverseSyncInput, ReverseSyncView } from "../../../../lib/reverse-etl";
import { createReverseSync, listReverseSyncs } from "../../../../lib/server/reverse-syncs";
import { provisionRetlBucketForSync } from "../../../../lib/server/reverse-retention";
import { configObjectAuditLog } from "../../../../lib/server/audit-log";

const query = z.object({ workspaceId: z.string() });
// verifyAccessWithRole resolves a slug to an id only for the access check; the handlers below and the saves they call
// use the value exactly as sent, so a slug lists nothing and a create is refused as "Reverse ETL is not enabled".
const workspaceIdNote =
  "`workspaceId` must be the workspace id (the `id` returned by `GET /api/workspace/{workspaceIdOrSlug}`), not the slug shown in the console URL: " +
  "these routes do not accept a slug, and with one a list comes back empty and a create is refused with 403.";
export const route = createRoute()
  .GET({
    auth: true,
    summary: "List Reverse ETL syncs",
    description:
      "Lists the Reverse ETL syncs of the workspace. A sync reads the rows of a model (`fromId`) and delivers them to a destination (`toId`). " +
      "Each item carries the saved options, the model and destination names, and the latest run. " +
      workspaceIdNote,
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
      "(`POST /api/{workspaceId}/config/destination`) first; `fromId` and `toId` are their ids. Reverse ETL must be enabled for the workspace. " +
      workspaceIdNote +
      "\n\n" +
      "- `requestId` must be a new UUID. It makes a retry after a network error safe: a reused `requestId` is checked against the sync's " +
      "current saved settings. If the request matches them, the existing sync's id is returned and nothing is created; if it does not " +
      "(the body differs from what is saved now, for example after the sync was edited, or the sync was deleted), the response is 409. " +
      "Do not use a 409 on a reused `requestId` as proof that a sync was not created: a request that matches the edited settings succeeds.\n" +
      "- `data.schedule` is a five-field cron expression in the dialect of a Kubernetes CronJob, which runs it (numbers, ranges, lists and steps; " +
      "weekdays are `0` to `6` where `0` is Sunday) or one of `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. " +
      "`data.timezone` is an IANA timezone name; omit it for UTC (an empty string is also treated as UTC). " +
      "An unparseable cron expression or an unknown timezone is rejected with 409, but the save check is looser than the scheduler's cron: " +
      "values such as `H * * * *` or `0 0 * * 7` (a weekday of 7 for Sunday) can be accepted when saved yet are not valid for the scheduler, " +
      "so the sync would not run on its schedule. " +
      "Omit the schedule for a sync that only runs on demand, and send `data.disabled: true` to create the sync paused.\n" +
      '- Webhook destinations: use `stream: "rows"` and `mode: "upsert"`, set `streamOptions.deliveryAttested: true` ' +
      "(delivery is at-least-once), and give each sync its own destination; a destination already used by a sync cannot be reused. " +
      "The webhook destination's `method` must be `POST` (its default); any other method is rejected with 409. " +
      "An `http://` destination URL also needs `streamOptions.allowInsecureHttp: true`. " +
      "The endpoint must be reachable on a public address, and every address its hostname resolves to must be public: creating the sync " +
      "only checks the URL's form, but delivery refuses private and internal addresses (`blocked_address`), so a sync pointed at one " +
      "saves and then delivers nothing.\n" +
      "- On Jitsu Cloud a webhook sync stores the rows of each run for recovery, so the workspace's storage duration " +
      "(data retention settings) must be above 0. Creating the sync succeeds either way, but with a storage duration of 0 the sync " +
      "is not scheduled and a manual run is refused with 409.\n" +
      "- Webhook `data.mapping` is the identity over the model columns. Only mapped columns are sent: " +
      'list each column to send as `"column": "column"` ' +
      "(rename columns in the model SQL), include every primary-key column, use at most 200 columns, " +
      "and name them with letters, digits and underscores, starting with a letter or underscore. An empty mapping is rejected. " +
      "The request schema also lists `data.objectMappings`, but a webhook sync does not support it and is rejected with 409: " +
      "shape nested objects in the model SQL and map the resulting column. A nested object built in SQL arrives as JSON only if the " +
      'model has `nestedObjects: "leaveAsIs"` (the default). With `"flatten"` a non-empty object is split into columns such as ' +
      "`details_status` first, so mapping `details` sends `null`; empty objects and arrays are kept under their own name.",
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
      409: "Conflict: the model or destination is not in this workspace, a webhook destination already serves another sync, the destination stream is not supported, the stream's required settings or mappings are missing or invalid for that destination (for example a required mapping that is not set), the settings fail the webhook checks (mapping, method, stream options, object mappings), the schedule or timezone cannot be used, or the requestId does not match the saved sync. Settings that fail a destination's own option schema may currently be returned as 500, not 409.",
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
