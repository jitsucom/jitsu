import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import "../../lib/openapi/setup";
import { z } from "zod";
import { route as reverseSync } from "../../pages/api/[workspaceId]/reverse-etl/sync";
import { route as reverseTasks } from "../../pages/api/[workspaceId]/reverse-etl/tasks";
import { route as modelsPreview } from "../../pages/api/[workspaceId]/models/preview";
import { route as modelsColumns } from "../../pages/api/[workspaceId]/models/columns";
import { ReverseSyncInput, ReverseSyncSettings, ReverseTask } from "../../lib/reverse-etl";
import { getTagInfo } from "../../lib/openapi/tags";
import { PreviewRequest, PreviewResult, WarehouseColumn } from "@jitsu/warehouse-query/src/schema";

const spec = (route: any, path: string) => route.toOpenAPISpec({ basePath: path }).routes as any[];
const SYNC = "/api/{workspaceId}/reverse-etl/sync";
const TASKS = "/api/{workspaceId}/reverse-etl/tasks";
const PREVIEW = "/api/{workspaceId}/models/preview";
const COLUMNS = "/api/{workspaceId}/models/columns";
const syncOps = spec(reverseSync, SYNC);
const taskOps = spec(reverseTasks, TASKS);
const previewOps = spec(modelsPreview, PREVIEW);
const columnOps = spec(modelsColumns, COLUMNS);
const op = (ops: any[], method: string) => ops.find(r => r.method === method);
const bodyExample = (o: any) => o?.request?.body?.content?.["application/json"]?.example;
const resultExample = (o: any) => o?.responses?.["200"]?.content?.["application/json"]?.example;

describe("OpenAPI: Reverse ETL run routes are registered", () => {
  it("lists the four routes in the public registry", () => {
    // Read as text: importing the registry pulls every route and needs the workspace packages built.
    const registry = readFileSync(new URL("../../lib/openapi/registry.ts", import.meta.url), "utf8");
    for (const path of [SYNC, TASKS, PREVIEW, COLUMNS]) expect(registry).toContain(`path: "${path}"`);
  });
});

describe("OpenAPI: update, delete and run a sync", () => {
  it("documents update, delete and run/cancel/refresh under the reverse-sync tag", () => {
    expect(op(syncOps, "put")?.summary).toBe("Update a Reverse ETL sync");
    expect(op(syncOps, "delete")?.summary).toBe("Delete a Reverse ETL sync");
    expect(op(syncOps, "post")?.summary).toBe("Run, cancel or refresh a Reverse ETL sync");
    for (const method of ["put", "delete", "post"]) expect(op(syncOps, method)?.tags).toEqual(["reverse-sync"]);
  });

  it("takes syncId as a query parameter, not a path parameter", () => {
    const o = op(syncOps, "post");
    expect(Object.keys(o.request.query.shape)).toContain("syncId");
    expect(Object.keys(o.request.params.shape)).toEqual(["workspaceId"]);
  });

  it("documents examples the routes themselves accept", () => {
    expect(() => z.union([ReverseSyncInput, ReverseSyncSettings]).parse(bodyExample(op(syncOps, "put")))).not.toThrow();
    const run: any = bodyExample(op(syncOps, "post"));
    expect(run).toEqual({ action: "run" });
    expect(() =>
      (op(syncOps, "post").request.body.content["application/json"].schema as z.ZodTypeAny).parse(run)
    ).not.toThrow();
    expect(resultExample(op(syncOps, "post"))).toEqual({ status: "started", taskId: expect.any(String) });
  });

  it("says which settings stay editable once a sync has run", () => {
    const d: string = op(syncOps, "put").description;
    // delivery() in lib/server/reverse-syncs.ts leaves out exactly these five.
    expect(d).toContain("`name`, `schedule`, `timezone`, `disabled` and `checkpointEvery`");
    expect(d).toContain("refused with 409");
    expect(d).toContain("workspace id");
  });

  it("says a sync must be paused and idle before it is deleted", () => {
    const d: string = op(syncOps, "delete").description;
    expect(d).toContain("paused first");
    expect(d).toContain("running, waiting or pending");
    expect(d).toContain("model and the destination are not deleted");
    expect(op(syncOps, "delete").responses["409"]?.description).toContain("not paused");
  });

  it("explains each action and that a 503 can hide a started run", () => {
    const d: string = op(syncOps, "post").description;
    for (const action of ['"action": "run"', '"action": "cancel"', '"action": "refresh"']) expect(d).toContain(action);
    expect(d).toContain("`canRefresh`");
    // The controller and taskView both allow a refresh for PENDING, WAITING, FAILED and CANCELLED.
    expect(d).toContain("pending, waiting, failed or cancelled");
    // The controller answers once the runner exists; the task row is written later by the runner's sidecar.
    expect(d).toContain("a lookup right after can come back empty");
    // A run that cannot start is still recorded as FAILED, with different errors: failReverseWorker (the runner ended
    // before it started) and Tasks.admissionFailed (the runner could not acquire the sync lease). No single message is quoted.
    expect(d).toContain("A run that cannot start can still be listed, as `FAILED`");
    expect(d).toContain("could not acquire the sync's lease");
    expect(d).not.toContain('"Reverse runner stopped before completing submission"');
    expect(d).toContain("A 503 does not prove that nothing started");
    const responses = op(syncOps, "post").responses;
    expect(responses["409"]?.description).toContain("Conflict");
    expect(responses["503"]?.description).toContain("may still have started");
  });

  it("declares 404 only where the handler can return it", () => {
    expect(op(syncOps, "put").responses["404"]).toBeDefined();
    expect(op(syncOps, "delete").responses["404"]).toBeDefined();
    // run, cancel and refresh answer an unknown sync or task with 409, never 404.
    expect(op(syncOps, "post").responses["404"]).toBeUndefined();
  });
});

describe("OpenAPI: list runs", () => {
  const get = op(taskOps, "get");

  it("is documented under the reverse-sync tag with its filters", () => {
    expect(get.summary).toBe("List Reverse ETL runs");
    expect(get.tags).toEqual(["reverse-sync"]);
    expect(Object.keys(get.request.query.shape).sort()).toEqual(["from", "status", "syncId", "taskId", "to"]);
  });

  it("documents an example result the route's own schema accepts", () => {
    const example: any = resultExample(get);
    expect(() => z.array(ReverseTask).parse(example.tasks)).not.toThrow();
    expect(example.logs).toEqual([]);
  });

  it("says which from and to values work, and that the others fail with 500", () => {
    // safeParseWithDate turns a timestamp that has seconds into a Date and the route's z.string().datetime() then rejects
    // it; one without seconds stays a string and passes (reproduced against the real helper). An offset fails the datetime
    // check. The failed parse is an ApiError without a status, which is 500.
    expect(get.description).toContain("only a UTC timestamp without seconds, such as `2026-12-09T08:00Z`");
    expect(get.description).toContain("fails with 500");
    expect(get.description).not.toContain("cannot be used at the moment");
    expect(get.description).not.toContain("ISO 8601 date-times that bound");
    // A 500 from a thrown non-ApiError has no `message` field, so no JSON body is declared for it.
    expect(get.responses["500"]?.content).toBeUndefined();
  });

  it("states the cap, the status aliases and when logs are returned", () => {
    expect(get.description).toContain("at most 100");
    // reverseTasks() maps COMPLETE to COMPLETE and SUCCESS, and PENDING to PENDING and WAITING.
    expect(get.description).toContain("also matches runs stored as `SUCCESS`");
    expect(get.description).toContain("also matches `WAITING`");
    expect(get.description).toContain("With `taskId`, `logs` holds that run's log lines");
    expect(get.description).toContain("gives an empty list, not an error");
  });
});

describe("OpenAPI: preview and inspect a model", () => {
  const preview = op(previewOps, "post");
  const columns = op(columnOps, "get");

  it("keeps both under the model tag", () => {
    expect(preview.tags).toEqual(["model"]);
    expect(columns.tags).toEqual(["model"]);
  });

  it("documents examples the routes' own schemas accept", () => {
    expect(() => PreviewRequest.parse(bodyExample(preview))).not.toThrow();
    expect(() => PreviewResult.parse(resultExample(preview))).not.toThrow();
    expect(() => z.object({ columns: z.array(WarehouseColumn) }).parse(resultExample(columns))).not.toThrow();
  });

  it("does not show sourceColumns in a leaveAsIs example", () => {
    // transformNestedPreview returns early for leaveAsIs, so sourceColumns is only present for flatten and stringify.
    expect(bodyExample(preview).nestedObjects).toBe("leaveAsIs");
    expect(resultExample(preview).sourceColumns).toBeUndefined();
    expect(preview.description).toContain("`sourceColumns` is returned only with `flatten` or `stringify`");
  });

  it("states the preview limits and which columns are which", () => {
    // previewRowLimit is 100 and the call is aborted after 30 seconds (routes/models/preview.ts).
    expect(preview.description).toContain("At most 100 rows");
    expect(preview.description).toContain("30 seconds");
    expect(preview.description).toContain("`sourceColumns`");
    expect(preview.description).toContain("single read-only `SELECT`");
  });

  it("explains that flattened models return the flattened names", () => {
    expect(columns.description).toContain("`details_status`");
    // stringify keeps the key and sends JSON text; only flatten renames.
    expect(columns.description).toContain("`stringify` keeps the name (`details`)");
    // An empty object is not expanded, so a sample can hold both the original name and the flattened one.
    expect(columns.description).toContain("An empty object is kept under its own name");
    expect(columns.description).toContain("a sample of rows");
    expect(columns.description).toContain("workspace id");
  });

  it("declares the errors the handlers throw", () => {
    expect(preview.responses["403"]?.description).toContain("not enabled for it");
    expect(preview.responses["404"]?.description).toContain("warehouse");
    expect(columns.responses["404"]?.description).toContain("model was not found");
    expect(columns.responses["400"]).toBeDefined();
  });
});

describe("OpenAPI: tag descriptions mention the new routes", () => {
  it("points from the tags to run, runs, preview and columns", () => {
    expect(getTagInfo("reverse-sync")?.description).toContain("`POST /api/{workspaceId}/reverse-etl/sync`");
    expect(getTagInfo("reverse-sync")?.description).toContain("`GET /api/{workspaceId}/reverse-etl/tasks`");
    expect(getTagInfo("model")?.description).toContain("Preview a Reverse ETL model");
  });
});
