import type { McpServer as SdkMcpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { NextApiRequest } from "next";
import { z } from "zod";
import { SessionUser } from "../../schema";
import { getResourceJsonSchema } from "../../schema/json-schema";
import { ApiError } from "../../shared/errors";
import { getServerLog } from "../log";
import { isMaintenanceActive, isReadOnly } from "../maintenance";
import { hasPermission, type WorkspaceRoleType } from "../../workspace-roles";
import { type ConfigObjectsService, WORKSPACES_PAGE_MAX } from "../config-objects-service";
import { type EventsLogService, QUERYABLE_TYPES } from "../events-log-service";
import { type SyncService } from "../sync-service";
import { type DebugService } from "../debug-service";
import { type ReportsService } from "../reports-service";
import { AUDIT_LOG_MAX_LIMIT, AUDIT_LOG_ORIGINS, type AuditLogService } from "../audit-log-service";

import { ReverseEtlService, ReverseTaskFilter } from "../reverse-etl-service";
import { ReverseSchemaOptions, reverseSyncSchema } from "../reverse-etl-schema";
import { ReverseSyncInput, ReverseSyncSettings } from "../../reverse-etl";
import { PreviewRequest } from "@jitsu/warehouse-query/src/schema";

const log = getServerLog("mcp-tools");

export interface ToolDeps {
  service: ConfigObjectsService;
  eventsLog: EventsLogService;
  syncs: SyncService;
  reverseEtl: ReverseEtlService;
  debug: DebugService;
  reports: ReportsService;
  auditLog: AuditLogService;
  /** The inbound HTTP request — scheduleSync derives the app base URL and EE auth from it. */
  req: NextApiRequest;
}

// Connections (links) are surfaced through the same generic tools as config objects,
// under the pseudo-type "connection", and dispatched to the link methods.
const CONNECTION = "connection";

// Tool annotations (MCP spec rev 2025-03-26) — clients use these hints to decide when
// to ask the user for confirmation. The spec defaults are the most pessimistic
// (destructiveHint: true, openWorldHint: true), so every tool sets them explicitly.
// openWorldHint marks tools whose execution reaches beyond Jitsu itself
// (connector probes against the user's source/destination, user function code).
// destructive/idempotent hints are spec-meaningless when readOnlyHint is true, but set them
// anyway for clients that apply the pessimistic defaults without checking readOnlyHint first.
const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
// Triggers work but writes only internal caches; safe to repeat; the connector contacts the external system.
const PROBE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
// Executes user function code (which may call anything); persists nothing itself.
const SANDBOXED_RUN: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
// Creates new state; each repeat call creates more (another resource, another task).
const ADDITIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
// Mutates state, but repeat calls have no additional effect.
const IDEMPOTENT_WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
// Overwrites or deletes state irreversibly.
const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

/** Build a SessionUser from the MCP auth context (see auth.ts `extra`). */
export function principalFromAuth(authInfo: AuthInfo | undefined): SessionUser {
  const extra = (authInfo?.extra ?? {}) as Record<string, any>;
  const userId = extra.userId;
  if (!userId) {
    throw new ApiError("No authenticated user on this MCP session", { status: 401 });
  }
  return {
    internalId: userId,
    externalId: extra.externalId ?? userId,
    email: extra.email ?? "",
    name: extra.name ?? extra.email ?? userId,
    loginProvider: extra.loginProvider ?? "mcp",
    authType: "mcp",
    tokenId: extra.refreshTokenId ?? null,
    tokenRole: extra.role ?? null,
    tokenWorkspaceId: extra.workspaceId ?? null,
  };
}

/** Run a tool body, turning success into JSON text and errors into an MCP error result. */
async function run(label: string, fn: () => Promise<any>): Promise<CallToolResult> {
  try {
    const data = await fn();
    return { content: [{ type: "text", text: JSON.stringify(data ?? null, null, 2) }] };
  } catch (e: any) {
    const status = e instanceof ApiError ? e.status : undefined;
    log.atWarn().withCause(e).log(`Tool ${label} failed`);
    const message = e?.message ?? "Unknown error";
    return {
      content: [{ type: "text", text: `Error${status ? ` (${status})` : ""}: ${message}` }],
      isError: true,
    };
  }
}

export function registerTools(sdkServer: SdkMcpServer, deps: ToolDeps) {
  const { service, eventsLog, syncs, reverseEtl, debug, reports, auditLog, req } = deps;
  const types = [...service.resourceTypes().filter(t => t !== "misc"), CONNECTION];
  const typeList = types.join(", ");
  const eventTypeList = QUERYABLE_TYPES.join(", ");

  // Mutating HTTP routes are blocked while writes are disabled (see createRoute
  // in lib/api.ts). MCP tools don't go through createRoute, so enforce the same
  // gate here: any tool not annotated read-only is rejected before its handler
  // runs. Distinguish a time-boxed maintenance window from the permanent
  // read-only switch (JITSU_CONSOLE_READ_ONLY) so the latter isn't mislabeled.
  //
  // A token limited to a role that cannot edit (the "read-only" choice on the consent page) is held to the same
  // line: it may call only the tools annotated read-only. Sync runs, resets, source checks and function runs are
  // refused too, because the page promises that such a client cannot run anything.
  const register: SdkMcpServer["registerTool"] = (name, config, cb) =>
    sdkServer.registerTool(name, config, (async (args: any, extra: any) => {
      const tokenRole = extra?.authInfo?.extra?.role as WorkspaceRoleType | null | undefined;
      if (!config.annotations?.readOnlyHint && tokenRole && !hasPermission(tokenRole, "editEntities")) {
        // the role is the same whether it comes from the consent page or from an API key; the arguments are not logged. The user
        // and the token are named so that the line can be followed up (ids only: the token id is not its secret).
        const who = `user ${extra?.authInfo?.extra?.userId ?? "unknown"}, token ${
          extra?.authInfo?.extra?.refreshTokenId ?? "unknown"
        }`;
        log
          .atInfo()
          .log(`Tool ${name} refused: the role of this connection (${tokenRole}) cannot make changes (${who})`);
        return {
          content: [
            {
              type: "text",
              text: `Error (403): '${name}' is not available because the role of this connection (${tokenRole}) is read-only.`,
            },
          ],
          isError: true,
        };
      }
      if (!config.annotations?.readOnlyHint && isReadOnly()) {
        const text = isMaintenanceActive()
          ? "Error (503): Jitsu is in maintenance mode; modifications are temporarily disabled."
          : "Error (503): Jitsu is read-only; modifications are disabled.";
        return {
          content: [
            {
              type: "text",
              text,
            },
          ],
          isError: true,
        };
      }
      return (cb as any)(args, extra);
    }) as any);

  const workspaceId = z.string().min(1).describe("Workspace ID from list_workspaces");
  const syncId = z.string().min(1).describe("Reverse ETL sync ID from list_reverse_syncs");
  const taskId = z.string().min(1).describe("Logical task ID from list_reverse_sync_tasks (not an attempt ID)");
  const reverseWrite = { ...DESTRUCTIVE, openWorldHint: true };

  register(
    "get_reverse_sync_schema",
    {
      title: "Discover Reverse ETL streams and mapping requirements",
      annotations: READ_ONLY,
      description:
        "List supported destinations/streams, or get a stream's defaults, settings JSON schema, mapping fields, required alternatives and object-composition properties. Pass current options to evaluate conditional requirements. Model CRUD uses the generic resource tools with type=model. Mapping values are model column names. isRequired/isHidden/configured are evaluated flags; row-dependent requirements are still checked at runtime.",
      inputSchema: {
        destinationType: z.string().optional(),
        streamId: z.string().optional(),
        options: ReverseSchemaOptions.optional(),
      },
    },
    async ({ destinationType, streamId, options }, ctx) =>
      run("get_reverse_sync_schema", async () => {
        principalFromAuth(ctx.authInfo);
        return reverseSyncSchema(destinationType, streamId, options);
      })
  );

  register(
    "list_reverse_syncs",
    {
      title: "List Reverse ETL syncs",
      annotations: READ_ONLY,
      description:
        "List saved Reverse ETL configurations, model/destination references, latest task and delivery-setting locks. Does not return destination credentials. Use these IDs with the dedicated Reverse ETL tools, not run_sync.",
      inputSchema: { workspaceId },
    },
    async (args, ctx) =>
      run("list_reverse_syncs", () => reverseEtl.list(principalFromAuth(ctx.authInfo), args.workspaceId))
  );

  register(
    "create_reverse_sync",
    {
      title: "Create a Reverse ETL sync",
      annotations: reverseWrite,
      description:
        "Create a model-to-destination sync. Get stream requirements with get_reverse_sync_schema first. Use a new UUID requestId for a new sync and reuse it only when retrying the identical request. Set sync.data.disabled=true to save paused; enabled scheduled syncs can upload/delete destination records. fromId is a model ID; toId is a destination ID. Does not immediately run the sync.",
      inputSchema: { workspaceId, requestId: z.string().uuid(), sync: ReverseSyncInput },
    },
    async (args, ctx) =>
      run("create_reverse_sync", () =>
        reverseEtl.create(principalFromAuth(ctx.authInfo), args.workspaceId, args.requestId, args.sync, req)
      )
  );

  register(
    "update_reverse_sync",
    {
      title: "Update a Reverse ETL sync",
      annotations: reverseWrite,
      description:
        "Supply a full sync configuration, or a partial settings object (disabled, schedule, timezone, name). Delivery changes respect the same saved-state locks as the UI. disabled=true pauses future runs; existing tasks must be cancelled separately. Enabling scheduled syncs can upload/delete destination records.",
      inputSchema: { workspaceId, syncId, sync: z.union([ReverseSyncInput, ReverseSyncSettings]) },
    },
    async (args, ctx) =>
      run("update_reverse_sync", () =>
        reverseEtl.update(principalFromAuth(ctx.authInfo), args.workspaceId, args.syncId, args.sync, req)
      )
  );

  register(
    "delete_reverse_sync",
    {
      title: "Delete a Reverse ETL sync",
      annotations: DESTRUCTIVE,
      description:
        "Soft-delete a paused sync after its active/pending tasks have stopped. Preserves acknowledged state and task history. Does not delete the destination audience or reset ownership.",
      inputSchema: { workspaceId, syncId },
    },
    async (args, ctx) =>
      run("delete_reverse_sync", () =>
        reverseEtl.delete(principalFromAuth(ctx.authInfo), args.workspaceId, args.syncId, req)
      )
  );

  register(
    "run_reverse_sync",
    {
      title: "Run a Reverse ETL sync",
      annotations: { ...reverseWrite, idempotentHint: false },
      description:
        "Start a new logical run of an enabled sync. May upload or remove destination records according to its mode. A controller timeout can mean the run started: inspect tasks before retrying. PENDING destination acceptance does not necessarily block another run.",
      inputSchema: { workspaceId, syncId },
    },
    async (args, ctx) =>
      run("run_reverse_sync", () =>
        reverseEtl.act(principalFromAuth(ctx.authInfo), args.workspaceId, args.syncId, { action: "run" }, req)
      )
  );

  register(
    "refresh_reverse_sync",
    {
      title: "Refresh a Reverse ETL run",
      annotations: { ...reverseWrite, idempotentHint: false },
      description:
        "Request status/reconciliation for an existing logical task whose canRefresh is true. Reuses task ID and logs; may resume outstanding submissions or mirror cleanup. Does not extract a new model snapshot. Inspect tasks before retrying an ambiguous controller error.",
      inputSchema: { workspaceId, syncId, taskId },
    },
    async (args, ctx) =>
      run("refresh_reverse_sync", () =>
        reverseEtl.act(
          principalFromAuth(ctx.authInfo),
          args.workspaceId,
          args.syncId,
          { action: "refresh", taskId: args.taskId },
          req
        )
      )
  );

  register(
    "cancel_reverse_sync",
    {
      title: "Cancel a Reverse ETL task",
      annotations: reverseWrite,
      description:
        "Request cancellation of an active/pending logical task. Poll tasks for completion; already accepted destination changes are not rolled back. Pause the sync separately to prevent scheduled runs.",
      inputSchema: { workspaceId, syncId, taskId },
    },
    async (args, ctx) =>
      run("cancel_reverse_sync", () =>
        reverseEtl.act(
          principalFromAuth(ctx.authInfo),
          args.workspaceId,
          args.syncId,
          { action: "cancel", taskId: args.taskId },
          req
        )
      )
  );

  register(
    "list_reverse_sync_tasks",
    {
      title: "List Reverse ETL tasks",
      annotations: READ_ONLY,
      description:
        "Return the latest 100 matching logical tasks, including delivery statistics, latest log level and canRefresh. Includes retained history of deleted syncs. PENDING includes legacy WAITING; COMPLETE includes legacy SUCCESS. Times use ISO-8601; to is inclusive. Use narrower time filters to inspect older history.",
      inputSchema: { workspaceId, ...ReverseTaskFilter.shape },
    },
    async ({ workspaceId, ...filter }, ctx) =>
      run("list_reverse_sync_tasks", () => reverseEtl.tasks(principalFromAuth(ctx.authInfo), workspaceId, filter))
  );

  register(
    "get_reverse_sync_logs",
    {
      title: "Read Reverse ETL task logs",
      annotations: READ_ONLY,
      description:
        "Return up to 500 latest runner diagnostic log lines, newest first, across all attempts of a logical task. Does not expose raw provider receipts, durable row payloads or credentials.",
      inputSchema: { workspaceId, syncId, taskId },
    },
    async (args, ctx) =>
      run("get_reverse_sync_logs", () =>
        reverseEtl.logs(principalFromAuth(ctx.authInfo), args.workspaceId, args.syncId, args.taskId)
      )
  );

  register(
    "preview_model",
    {
      title: "Preview a Reverse ETL model",
      annotations: PROBE,
      description:
        "Execute a validated read-only model query against a saved warehouse, returning up to 100 rows and column types. Requires edit permission. May return sensitive source-row data; use get_model_columns when only schema is needed. Query timeout is 30 seconds.",
      inputSchema: { workspaceId, ...PreviewRequest.shape },
    },
    async ({ workspaceId, ...input }, ctx) =>
      run("preview_model", () => reverseEtl.preview(principalFromAuth(ctx.authInfo), workspaceId, input, ctx.signal))
  );

  register(
    "get_model_columns",
    {
      title: "Inspect a Reverse ETL model's columns",
      annotations: PROBE,
      description:
        "Inspect the saved model's output column names and types without returning row values. Requires edit permission and contacts the warehouse; timeout is 30 seconds.",
      inputSchema: { workspaceId, modelId: z.string().min(1) },
    },
    async (args, ctx) =>
      run("get_model_columns", () =>
        reverseEtl.columns(principalFromAuth(ctx.authInfo), args.workspaceId, args.modelId, ctx.signal)
      )
  );

  register(
    "list_workspaces",
    {
      title: "List workspaces",
      annotations: READ_ONLY,
      description:
        "List the Jitsu workspaces the authenticated user can access (paginated, max 100 per page). " +
        "Returns { workspaces, total, limit, offset, hasMore }; page with `offset` while `hasMore` is true. " +
        "Use a workspace `id` as the `workspaceId` argument to other tools.",
      inputSchema: {
        limit: z.number().optional().describe(`Page size (1–${WORKSPACES_PAGE_MAX}, default ${WORKSPACES_PAGE_MAX})`),
        offset: z.number().optional().describe("Number of workspaces to skip (default 0)"),
      },
    },
    async ({ limit, offset }, ctx) =>
      run("list_workspaces", () => service.listWorkspaces(principalFromAuth(ctx.authInfo), { limit, offset }))
  );

  register(
    "list_resources",
    {
      title: "List resources",
      annotations: READ_ONLY,
      description: `List configuration resources of a given type in a workspace. type ∈ {${typeList}}. Use "${CONNECTION}" for connections (links between streams/services and destinations).`,
      inputSchema: {
        workspaceId: z.string().describe("Workspace id (from list_workspaces)"),
        type: z.string().describe(`Resource type: one of ${typeList}`),
      },
    },
    async ({ workspaceId, type }, ctx) =>
      run("list_resources", () => {
        const user = principalFromAuth(ctx.authInfo);
        return type === CONNECTION ? service.listLinks(user, workspaceId) : service.list(user, workspaceId, type);
      })
  );

  register(
    "get_resource",
    {
      title: "Get resource",
      annotations: READ_ONLY,
      description: `Get a single configuration resource by id. type ∈ {${typeList}}.`,
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().describe(`Resource type: one of ${typeList}`),
        id: z.string().describe("Resource id"),
      },
    },
    async ({ workspaceId, type, id }, ctx) =>
      run("get_resource", async () => {
        const user = principalFromAuth(ctx.authInfo);
        if (type === CONNECTION) {
          const links = await service.listLinks(user, workspaceId);
          const found = links.find((l: any) => l.id === id);
          if (!found) {
            throw new ApiError(`connection with id ${id} does not exist`, { status: 404 });
          }
          return found;
        }
        return service.get(user, workspaceId, type, id);
      })
  );

  register(
    "get_resource_schema",
    {
      title: "Get resource schema",
      annotations: READ_ONLY,
      description:
        `JSON Schema describing the payload for creating/updating a resource. type ∈ {${typeList}}. ` +
        `Use \`subtype\` to narrow: a destination/service kind (e.g. "postgres"), or for "${CONNECTION}" the connection kind ("sync", or a destination type for push connections).`,
      inputSchema: {
        type: z.string().describe(`Resource type: one of ${typeList}`),
        subtype: z.string().optional().describe('e.g. "postgres" for a destination, or "sync" for a connection'),
      },
    },
    async ({ type, subtype }) =>
      run("get_resource_schema", async () => getResourceJsonSchema(type === CONNECTION ? "link" : type, subtype))
  );

  register(
    "create_resource",
    {
      title: "Create resource",
      annotations: ADDITIVE,
      description:
        `Create a configuration resource. type ∈ {${typeList}}. \`data\` must match get_resource_schema for the type. ` +
        `For "${CONNECTION}", \`data\` is the connection body: { fromId, toId, type: "push"|"sync", data }. Use create_reverse_sync for Reverse ETL.`,
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().describe(`Resource type: one of ${typeList}`),
        data: z.record(z.any()).describe("Resource payload (see get_resource_schema)"),
      },
    },
    async ({ workspaceId, type, data }, ctx) =>
      run("create_resource", () => {
        const user = principalFromAuth(ctx.authInfo);
        if (type === CONNECTION) {
          return service.upsertLink(user, workspaceId, data as any, { strict: true });
        }
        // MCP callers pass `data` without an id; mint one server-side.
        return service.create(user, workspaceId, type, data, { generateId: true });
      })
  );

  register(
    "update_resource",
    {
      title: "Update resource",
      annotations: DESTRUCTIVE,
      description:
        `Update a configuration resource by id (merged into the existing object). type ∈ {${typeList}}. ` +
        `For "${CONNECTION}", \`data\` is the connection body and the link is upserted by id.`,
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().describe(`Resource type: one of ${typeList}`),
        id: z.string().describe("Resource id"),
        data: z.record(z.any()).describe("Fields to update (see get_resource_schema)"),
      },
    },
    async ({ workspaceId, type, id, data }, ctx) =>
      run("update_resource", async () => {
        const user = principalFromAuth(ctx.authInfo);
        if (type === CONNECTION) {
          return service.updateLink(user, workspaceId, id, data as any);
        }
        await service.update(user, workspaceId, type, id, data);
        return { id, updated: true };
      })
  );

  register(
    "delete_resource",
    {
      title: "Delete resource",
      annotations: DESTRUCTIVE,
      description: `Delete a configuration resource by id (soft delete). type ∈ {${typeList}}.`,
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().describe(`Resource type: one of ${typeList}`),
        id: z.string().describe("Resource id"),
      },
    },
    async ({ workspaceId, type, id }, ctx) =>
      run("delete_resource", async () => {
        const user = principalFromAuth(ctx.authInfo);
        if (type === CONNECTION) {
          return service.deleteLink(user, workspaceId, { id });
        }
        const deleted = await service.delete(user, workspaceId, type, id);
        return deleted ? { id, deleted: true } : { id, deleted: false, reason: "not found" };
      })
  );

  // ─── Observability: events log ────────────────────────────────────────────

  register(
    "list_event_sources",
    {
      title: "List event sources",
      annotations: READ_ONLY,
      description:
        `List the sources (actors) you can pass as \`source\` to query_events, for a workspace. ` +
        `Optionally narrow by \`type\`: "incoming" → streams; "function"/"bulker_batch"/"bulker_stream" → ` +
        `connections, destinations, profile builders; "dead-letter" adds the "all" sentinel.`,
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().optional().describe(`Optional view to scope sources: one of ${eventTypeList}`),
      },
    },
    async ({ workspaceId, type }, ctx) =>
      run("list_event_sources", () => eventsLog.listEventSources(principalFromAuth(ctx.authInfo), workspaceId, type))
  );

  register(
    "query_events",
    {
      title: "Query events",
      annotations: READ_ONLY,
      description:
        `Read recent event-log records for a workspace. type ∈ {${eventTypeList}}. ` +
        `\`source\` filters to one actor (a stream id for "incoming"; a connection id for "function"/"bulker_*"; ` +
        `any actor or "all" for "dead-letter"). Omit \`source\` (or pass "all") to query across ALL the ` +
        `workspace's sources. Use list_event_sources to discover ids. Results are newest-first, capped by \`limit\`.`,
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().describe(`Log type: one of ${eventTypeList}`),
        source: z.string().optional().describe('Source/actor id, or "all"/omitted for all sources'),
        limit: z.number().optional().describe("Max records (default 50, max 1000)"),
        levels: z.string().optional().describe('Comma-separated log levels, e.g. "error,warn" (events_log types only)'),
        start: z.string().datetime({ offset: true }).optional().describe("ISO timestamp — only records at/after this"),
        end: z.string().datetime({ offset: true }).optional().describe("ISO timestamp — only records before this"),
        search: z.string().optional().describe("Substring match on the record body"),
      },
    },
    async ({ workspaceId, type, source, limit, levels, start, end, search }, ctx) =>
      run("query_events", () => {
        const user = principalFromAuth(ctx.authInfo);
        if (type === "dead-letter") {
          return eventsLog.queryDeadLetter(user, workspaceId, { source, limit, start, end, search });
        }
        return eventsLog.queryEventsLog(user, workspaceId, type, { source, limit, levels, start, end, search });
      })
  );

  // ─── Syncs: source → destination lifecycle ─────────────────────────────────

  register(
    "run_sync",
    {
      title: "Run sync",
      annotations: ADDITIVE,
      description:
        'Schedule a sync (a connection of type "sync") to run immediately. Returns the new `taskId`; ' +
        "poll list_sync_tasks with it for status and get_sync_logs for output. If a task is already running " +
        "the call fails and returns `runningTask` — pass ignoreRunning=true to cancel it and start anyway. " +
        "fullSync=true drops the saved cursor and re-syncs from scratch. For model-to-destination Reverse ETL use run_reverse_sync.",
      inputSchema: {
        workspaceId: z.string(),
        syncId: z.string().describe('Connection id of type "sync" (see list_resources with type "connection")'),
        fullSync: z.boolean().optional().describe("Drop saved state and re-sync from scratch"),
        ignoreRunning: z.boolean().optional().describe("Cancel an in-flight task and start a new one"),
      },
    },
    async ({ workspaceId, syncId, fullSync, ignoreRunning }, ctx) =>
      run("run_sync", () =>
        syncs.runSync(principalFromAuth(ctx.authInfo), workspaceId, { syncId, fullSync, ignoreRunning }, req)
      )
  );

  register(
    "cancel_sync",
    {
      title: "Cancel sync",
      annotations: IDEMPOTENT_WRITE,
      description:
        "Cancel a running sync task. Cancellation is asynchronous — poll list_sync_tasks until the task " +
        "status becomes CANCELLED. For Reverse ETL use cancel_reverse_sync.",
      inputSchema: {
        workspaceId: z.string(),
        syncId: z.string(),
        taskId: z.string().describe("The running task id (from run_sync or list_sync_tasks)"),
      },
    },
    async ({ workspaceId, syncId, taskId }, ctx) =>
      run("cancel_sync", () => syncs.cancelSync(principalFromAuth(ctx.authInfo), workspaceId, { syncId, taskId }))
  );

  register(
    "list_sync_tasks",
    {
      title: "List sync tasks",
      annotations: READ_ONLY,
      description:
        "Up to 50 most recent sync tasks in a workspace, newest first. Filter by `syncId`, a single `taskId` " +
        "(returns `task`), `status` (RUNNING, SUCCESS, PARTIAL, FAILED, CANCELLED, SKIPPED), and a `from`/`to` " +
        "time window. Reverse ETL IDs are supported; use list_reverse_sync_tasks for delivery statistics and refresh eligibility.",
      inputSchema: {
        workspaceId: z.string(),
        syncId: z.string().optional(),
        taskId: z.string().optional(),
        status: z.string().optional(),
        from: z.string().datetime({ offset: true }).optional().describe("ISO timestamp — tasks started at/after"),
        to: z.string().datetime({ offset: true }).optional().describe("ISO timestamp — tasks started before"),
      },
    },
    async ({ workspaceId, syncId, taskId, status, from, to }, ctx) =>
      run("list_sync_tasks", () =>
        syncs.listSyncTasks(principalFromAuth(ctx.authInfo), workspaceId, { syncId, taskId, status, from, to })
      )
  );

  register(
    "get_audit_log",
    {
      title: "Get audit log",
      annotations: READ_ONLY,
      description:
        "Audit log entries, newest first: configuration changes (with a field-level `diff`, secrets masked), " +
        "membership changes, and login/logout events. Pass `workspaceId` (id or slug) to read one workspace — " +
        "requires the owner role there; omit it for the cross-workspace view, which is available to platform " +
        "admins only. Filter by `type` and `severity` (comma-separated), `origin` (comma-separated subset of " +
        AUDIT_LOG_ORIGINS.join(", ") +
        " — `mcp` is what this server writes), and a `from`/`to` time window. Returns `{ items, nextCursor }`; " +
        "when `nextCursor` is present, pass it back as `cursor` to fetch the next page.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace id or slug; omit for all workspaces (admin only)"),
        type: z.string().optional().describe("Comma-separated event types, e.g. config-object-update,auth-login"),
        severity: z.string().optional().describe("Comma-separated severities, e.g. info,warn"),
        origin: z
          .string()
          .optional()
          .describe(`Comma-separated subset of ${AUDIT_LOG_ORIGINS.join(", ")}`),
        from: z.string().datetime({ offset: true }).optional().describe("ISO timestamp — entries at/after"),
        to: z.string().datetime({ offset: true }).optional().describe("ISO timestamp — entries at/before"),
        cursor: z.string().optional().describe("`nextCursor` from the previous page"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(AUDIT_LOG_MAX_LIMIT)
          .optional()
          .describe(`Page size (default 50, max ${AUDIT_LOG_MAX_LIMIT})`),
      },
    },
    async ({ workspaceId, type, severity, origin, from, to, cursor, limit }, ctx) =>
      run("get_audit_log", () =>
        auditLog.list(principalFromAuth(ctx.authInfo), {
          workspaceId,
          type,
          severity,
          origin,
          from: from ? new Date(from) : undefined,
          to: to ? new Date(to) : undefined,
          cursor,
          limit,
        })
      )
  );

  register(
    "get_sync_logs",
    {
      title: "Get sync task logs",
      annotations: READ_ONLY,
      description: "Log records of a sync task, newest first (default 200 records, max 5000).",
      inputSchema: {
        workspaceId: z.string(),
        syncId: z.string(),
        taskId: z.string(),
        limit: z.number().int().optional().describe("Max records (default 200, max 5000)"),
      },
    },
    async ({ workspaceId, syncId, taskId, limit }, ctx) =>
      run("get_sync_logs", () =>
        syncs.getSyncLogs(principalFromAuth(ctx.authInfo), workspaceId, { syncId, taskId, limit })
      )
  );

  register(
    "get_connector_spec",
    {
      title: "Get connector spec",
      annotations: PROBE,
      description:
        "JSON schema of a connector package's credentials (the `credentials` field of a service). " +
        "ASYNC: the first call starts a fetch on the sync controller and returns `{ ok: false, pending: true }` — " +
        "call again (every few seconds) until `ok: true` and `specs` is set, or `error` is returned. " +
        "force=true bypasses the cache.",
      inputSchema: {
        workspaceId: z.string(),
        package: z.string().describe('Connector package, e.g. "airbyte/source-github"'),
        version: z.string().describe('Package version, e.g. "latest" or a specific tag'),
        force: z.boolean().optional(),
      },
    },
    async ({ workspaceId, package: pkg, version, force }, ctx) =>
      run("get_connector_spec", () =>
        syncs.getConnectorSpec(principalFromAuth(ctx.authInfo), workspaceId, { package: pkg, version, force })
      )
  );

  register(
    "discover_streams",
    {
      title: "Discover source streams",
      annotations: PROBE,
      description:
        "Ask the connector of an existing service to list its available streams (the catalog used to configure " +
        "a sync). ASYNC: returns `{ ok: false, pending: true }` while running — call again (every few seconds) " +
        "until `ok: true` and `catalog` is set. refresh=true re-fetches an already-cached catalog; force=true " +
        "ignores the cache entirely.",
      inputSchema: {
        workspaceId: z.string(),
        serviceId: z.string().describe("Service (source) id"),
        refresh: z.boolean().optional(),
        force: z.boolean().optional(),
      },
    },
    async ({ workspaceId, serviceId, refresh, force }, ctx) =>
      run("discover_streams", () =>
        syncs.discoverStreams(principalFromAuth(ctx.authInfo), workspaceId, { serviceId, refresh, force })
      )
  );

  register(
    "check_source_credentials",
    {
      title: "Check source credentials",
      annotations: PROBE,
      description:
        "Start an async credentials check for an existing service (source) using its stored config. " +
        "Returns `{ pending: true, storageKey }` — poll get_source_check_result with the storageKey " +
        "until it resolves. For destinations use test_connection instead (synchronous).",
      inputSchema: {
        workspaceId: z.string(),
        serviceId: z.string().describe("Service (source) id"),
      },
    },
    async ({ workspaceId, serviceId }, ctx) =>
      run("check_source_credentials", () =>
        syncs.triggerSourceCheck(principalFromAuth(ctx.authInfo), workspaceId, { serviceId })
      )
  );

  register(
    "get_source_check_result",
    {
      title: "Get source check result",
      annotations: READ_ONLY,
      description:
        "Poll the result of check_source_credentials: `{ ok: true }` on success, `{ ok: false, error }` on " +
        "failure, `{ ok: false, pending: true }` while still running.",
      inputSchema: {
        workspaceId: z.string(),
        storageKey: z.string().describe("The storageKey returned by check_source_credentials"),
      },
    },
    async ({ workspaceId, storageKey }, ctx) =>
      run("get_source_check_result", () =>
        syncs.getSourceCheckResult(principalFromAuth(ctx.authInfo), workspaceId, storageKey)
      )
  );

  register(
    "get_sync_state",
    {
      title: "Get sync state",
      annotations: READ_ONLY,
      description: "The saved incremental cursor of a sync, keyed by stream (empty object if none saved).",
      inputSchema: {
        workspaceId: z.string(),
        syncId: z.string(),
      },
    },
    async ({ workspaceId, syncId }, ctx) =>
      run("get_sync_state", () => syncs.getSyncState(principalFromAuth(ctx.authInfo), workspaceId, syncId))
  );

  register(
    "reset_sync_state",
    {
      title: "Reset sync state",
      annotations: DESTRUCTIVE,
      description:
        "Delete the saved cursor of a sync so the next run re-syncs from scratch. Pass `stream` to reset a " +
        "single stream, omit it to reset all. Fails while the sync is running. Returns the remaining state.",
      inputSchema: {
        workspaceId: z.string(),
        syncId: z.string(),
        stream: z.string().optional().describe("Stream name to reset; omit to reset every stream"),
      },
    },
    async ({ workspaceId, syncId, stream }, ctx) =>
      run("reset_sync_state", () =>
        syncs.resetSyncState(principalFromAuth(ctx.authInfo), workspaceId, { syncId, stream })
      )
  );

  // ─── Testing & debugging ───────────────────────────────────────────────────

  register(
    "test_connection",
    {
      title: "Test connection",
      annotations: PROBE,
      description:
        "Synchronously test destination credentials via bulker. Pass `id` to test an existing destination as " +
        "stored, or `config` (see get_resource_schema) to test an unsaved config — masked secrets in `config` " +
        "are resolved from the object referenced by `config.id`. For services (sources) use " +
        "check_source_credentials instead.",
      inputSchema: {
        workspaceId: z.string(),
        type: z.string().optional().describe('Resource type, default "destination"'),
        id: z.string().optional().describe("Existing object id (used when `config` is omitted)"),
        config: z.record(z.any()).optional().describe("Full config to test (alternative to `id`)"),
      },
    },
    async ({ workspaceId, type, id, config }, ctx) =>
      run("test_connection", () =>
        debug.testConnection(principalFromAuth(ctx.authInfo), workspaceId, type ?? "destination", { id, config })
      )
  );

  register(
    "run_function",
    {
      title: "Run function",
      annotations: SANDBOXED_RUN,
      description:
        "Run a transformation function against a sample event on the workspace's functions server and return " +
        "the result, logs, and store mutations. `code` omitted → the stored function's draft/code is used. " +
        "Nothing is persisted; events are not sent anywhere.",
      inputSchema: {
        workspaceId: z.string(),
        functionId: z.string().describe('Function id (see list_resources with type "function")'),
        event: z.record(z.any()).describe("Sample event to run the function against"),
        code: z.string().optional().describe("Override the function code; omit to run the stored draft/code"),
        variables: z.record(z.any()).optional().describe("Environment variables visible to the function"),
        store: z.record(z.any()).optional().describe("Initial persistent-store contents"),
      },
    },
    async ({ workspaceId, functionId, event, code, variables, store }, ctx) =>
      run("run_function", () =>
        debug.runFunction(principalFromAuth(ctx.authInfo), workspaceId, { functionId, event, code, variables, store })
      )
  );

  register(
    "run_profile_builder",
    {
      title: "Run profile builder",
      annotations: SANDBOXED_RUN,
      description:
        "Run a profile-builder function against sample events and return the computed profile, logs, and store " +
        "mutations. `code`/`settings` omitted → loaded from the stored profile builder. Nothing is persisted.",
      inputSchema: {
        workspaceId: z.string(),
        profileBuilderId: z.string(),
        events: z.array(z.record(z.any())).describe("Sample events of one user to aggregate"),
        code: z.string().optional().describe("Override the profile function code"),
        settings: z.record(z.any()).optional().describe("Override the profile-builder settings"),
        version: z.number().int().optional().describe("Profile-builder version to run; omit for the current one"),
        store: z.record(z.any()).optional().describe("Initial persistent-store contents"),
      },
    },
    async ({ workspaceId, profileBuilderId, events, code, settings, version, store }, ctx) =>
      run("run_profile_builder", () =>
        debug.runProfileBuilder(principalFromAuth(ctx.authInfo), workspaceId, {
          profileBuilderId,
          events,
          code,
          settings,
          version,
          store,
        })
      )
  );

  // ─── Reports & stats ───────────────────────────────────────────────────────

  register(
    "get_event_stat",
    {
      title: "Get event statistics",
      annotations: READ_ONLY,
      description:
        "Event counts per period, connection, stream, destination, and status (success/dropped/error) for a " +
        "workspace. Defaults to the last month with day granularity.",
      inputSchema: {
        workspaceId: z.string(),
        start: z.string().datetime({ offset: true }).optional(),
        end: z.string().datetime({ offset: true }).optional(),
        granularity: z.enum(["day", "hour"]).optional(),
      },
    },
    async ({ workspaceId, start, end, granularity }, ctx) =>
      run("get_event_stat", () =>
        reports.eventStat(principalFromAuth(ctx.authInfo), workspaceId, { start, end, granularity })
      )
  );

  register(
    "get_sync_stat",
    {
      title: "Get sync statistics",
      annotations: READ_ONLY,
      description:
        "Number of distinct source→destination pairs with at least one successful sync task in the period " +
        "(defaults to the last month).",
      inputSchema: {
        workspaceId: z.string(),
        start: z.string().datetime({ offset: true }).optional(),
        end: z.string().datetime({ offset: true }).optional(),
      },
    },
    async ({ workspaceId, start, end }, ctx) =>
      run("get_sync_stat", () => reports.syncStat(principalFromAuth(ctx.authInfo), workspaceId, { start, end }))
  );

  register(
    "get_profile_builder_stats",
    {
      title: "Get profile builder stats",
      annotations: READ_ONLY,
      description:
        "Build progress of a profile-builder version: status (ready/building/unknown), processed/total users, " +
        "and speed. `version` omitted → the current version.",
      inputSchema: {
        workspaceId: z.string(),
        profileBuilderId: z.string(),
        version: z.number().optional(),
      },
    },
    async ({ workspaceId, profileBuilderId, version }, ctx) =>
      run("get_profile_builder_stats", () =>
        reports.profileBuilderStats(principalFromAuth(ctx.authInfo), workspaceId, { profileBuilderId, version })
      )
  );
}
