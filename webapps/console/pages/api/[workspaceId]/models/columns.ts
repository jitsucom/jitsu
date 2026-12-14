import { z } from "zod";
import { WarehouseColumn } from "@jitsu/warehouse-query/src/schema";
import { createRoute, verifyAccessWithRole } from "../../../../lib/api";
import { db } from "../../../../lib/server/db";
import { modelColumns } from "../../../../lib/server/reverse-etl-models";
import { reverseWorkspaceIdNote } from "../../../../lib/openapi/notes";

export const route = createRoute()
  .GET({
    auth: true,
    query: z.object({ workspaceId: z.string(), modelId: z.string().min(1) }),
    result: z.object({ columns: z.array(WarehouseColumn) }),
    summary: "Inspect a saved Reverse ETL model's columns",
    description:
      "Returns the columns of a saved model (`modelId`, query), which are the names a sync's `data.mapping` can use. " +
      'With `nestedObjects: "leaveAsIs"` they are the columns of the model\'s query. With `"flatten"` or `"stringify"` a sample of rows is read to find the nested fields. ' +
      "`flatten` splits each nested object into columns named after its path (for example `details_status`); `stringify` keeps the name (`details`) " +
      "and sends the object as JSON text. An empty object is kept under its own name, so a sample can return both `details` and `details_status`. " +
      "The call is stopped after 30 seconds. Reverse ETL must be enabled for the workspace, and this needs the permission to edit entities. " +
      reverseWorkspaceIdNote,
    tags: ["model"],
    resultExample: {
      columns: [
        { name: "id", type: "number" },
        { name: "status", type: "string" },
        { name: "updated_at", type: "timestamp" },
      ],
    },
    errorResponses: {
      400: "The warehouse could not be reached or refused the query, the connection settings are invalid, or the call timed out.",
      403: "No access to this workspace, or Reverse ETL is not enabled for it.",
      404: "The model was not found in this workspace.",
    },
  })
  .handler(async ({ user, query: { workspaceId, modelId }, res }) => {
    await verifyAccessWithRole(user, workspaceId, "editEntities");
    res.setHeader("Cache-Control", "no-store");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    const cancel = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", cancel);
    try {
      return await modelColumns(db.prisma(), workspaceId, modelId, controller.signal);
    } finally {
      clearTimeout(timeout);
      res.off("close", cancel);
    }
  });

export default route.toNextApiHandler();
