import { z } from "zod";
import { PreviewRequest, PreviewResult } from "@jitsu/warehouse-query/src/schema";
import { createRoute, verifyAccessWithRole } from "../../../../lib/api";
import { db } from "../../../../lib/server/db";
import { previewModel } from "../../../../lib/server/reverse-etl-models";
import { reverseWorkspaceIdNote } from "../../../../lib/openapi/notes";

export const route = createRoute()
  .POST({
    auth: true,
    query: z.object({ workspaceId: z.string() }),
    body: PreviewRequest,
    result: PreviewResult,
    summary: "Preview a Reverse ETL model",
    description:
      "Runs a model's query against a warehouse destination and returns a sample, so you can check the query and its columns before saving the model. " +
      "`warehouseId` is the id of a saved warehouse destination in this workspace (the model's `warehouseId`). `query` must be a single read-only `SELECT`. " +
      "At most 100 rows come back, with `truncated: true` if there were more. The call is stopped after 30 seconds. " +
      "`columns` are the fields after `nestedObjects` is applied (default `leaveAsIs`), which are the names a sync can map; `sourceColumns` are the query's own columns, " +
      "the ones usable as a primary key, cursor or delete column. Reverse ETL must be enabled for the workspace, and this needs the permission to edit entities. " +
      reverseWorkspaceIdNote,
    tags: ["model"],
    bodyExample: {
      warehouseId: "orders-warehouse",
      query: "SELECT id, status, amount, updated_at FROM public.orders",
      nestedObjects: "leaveAsIs",
    },
    resultExample: {
      columns: [
        { name: "id", type: "number" },
        { name: "status", type: "string" },
      ],
      sourceColumns: [
        { name: "id", type: "number" },
        { name: "status", type: "string" },
      ],
      rows: [{ id: 1, status: "paid" }],
      truncated: false,
    },
    errorResponses: {
      400: "The query is not a valid read-only `SELECT`, the warehouse refused or could not run it, or the preview failed or timed out.",
      403: "No access to this workspace, or Reverse ETL is not enabled for it.",
      404: "The warehouse destination was not found in this workspace.",
    },
  })
  .handler(async ({ user, query: { workspaceId }, body, res }) => {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    const cancel = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", cancel);
    try {
      return await previewModel(
        db.prisma(),
        workspaceId,
        body.warehouseId,
        body.query,
        controller.signal,
        body.nestedObjects
      );
    } finally {
      clearTimeout(timeout);
      res.off("close", cancel);
    }
  });

export default route.toNextApiHandler();
