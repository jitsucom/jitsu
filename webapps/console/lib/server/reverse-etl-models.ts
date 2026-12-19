import type { PrismaClient } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import { createWarehouseReader, getWarehouseSqlDialect } from "@jitsu/warehouse-query";
import {
  ModelDefinition,
  supportsWarehouseReader,
  warehouseReaderSupportDescription,
} from "@jitsu/warehouse-query/src/schema";
import { isBlockedAddressError } from "@jitsu/core-functions-lib";
import { ApiError } from "../shared/errors";
import { warehouseErrorMessage } from "./warehouse-errors";
import { previewModelRows } from "@jitsu/warehouse-query/src/reader";

type ModelDb = Pick<PrismaClient, "workspace" | "configurationObject" | "configurationObjectLink" | "$queryRaw">;

// Serialize reference checks with config writes across console instances. Remote
// warehouse inspection happens BEFORE this short transaction, never under a lock.
export async function modelMutation<T>(
  prisma: PrismaClient,
  workspaceId: string,
  type: string,
  write: (db: ModelDb) => Promise<T>
): Promise<T> {
  if (!["model", "destination"].includes(type)) return write(prisma);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`retl-models:${workspaceId}`}, 0))`;
    return write(tx);
  });
}

export async function recheckModelWarehouse(
  prisma: ModelDb,
  workspaceId: string,
  warehouseId: string,
  inspectedConfig: unknown
) {
  // Called only by create/update inside modelMutation's final transaction, after
  // remote inspection. The row lock also serializes with flag updates that do not
  // take our advisory lock, keeping the gate stable until the model write commits.
  await prisma.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR SHARE`;
  await assertModelsEnabled(prisma, workspaceId);
  const current = await getModelWarehouse(prisma, workspaceId, warehouseId);
  if (!isDeepStrictEqual(current, inspectedConfig))
    throw new ApiError("Warehouse changed during validation. Save the model again.", { status: 409 });
}

export async function assertModelsEnabled(prisma: ModelDb, workspaceId: string) {
  const workspace = await prisma.workspace.findFirst({ where: { id: workspaceId, deleted: false } });
  if (!workspace?.featuresEnabled.includes("reverse-etl")) {
    throw new ApiError("Reverse ETL is not enabled for this workspace", { status: 403 });
  }
}

export async function getModelWarehouse(prisma: ModelDb, workspaceId: string, warehouseId: string) {
  const object = await prisma.configurationObject.findFirst({
    where: { id: warehouseId, workspaceId, type: "destination", deleted: false },
  });
  if (!object) throw new ApiError("Warehouse destination not found in this workspace", { status: 404 });
  const config = object.config as Record<string, any>;
  if (!supportsWarehouseReader(config)) {
    throw new ApiError(warehouseReaderSupportDescription, {
      status: 400,
    });
  }
  return config;
}

export async function validateModelForSave(prisma: PrismaClient, workspaceId: string, input: unknown) {
  await assertModelsEnabled(prisma, workspaceId);
  const model = ModelDefinition.parse(input);
  const config = await getModelWarehouse(prisma, workspaceId, model.warehouseId);
  // Authorized users get actionable SQL diagnostics, with connection secrets redacted.
  try {
    getWarehouseSqlDialect(config.destinationType).validateQuery(model.query);
  } catch (e) {
    throw new ApiError(warehouseErrorMessage(e, config, "Invalid model query."), { status: 400 });
  }
  const reader = safeReader(config);
  try {
    let columns;
    try {
      columns = await reader.columns(model.query, AbortSignal.timeout(30_000));
    } catch (e) {
      throw new ApiError(warehouseErrorMessage(e, config, "Could not inspect model columns."), { status: 400 });
    }
    try {
      reader.sql.validateColumns(model, columns);
    } catch (e) {
      throw new ApiError((e as Error).message, { status: 400 });
    }
  } finally {
    await reader.close();
  }
  return config;
}

function safeReader(config: Record<string, any>) {
  try {
    return createWarehouseReader(config);
  } catch (e) {
    // Only the address refusal keeps its own text: other constructor errors may quote connection settings
    throw new ApiError(
      isBlockedAddressError(e)
        ? "Warehouse host is not a public address"
        : "Warehouse connection settings are invalid or unsupported",
      { status: 400 }
    );
  }
}

/** Return mapping columns only; transformed models sample bounded rows to discover nested fields. */
export async function modelColumns(prisma: PrismaClient, workspaceId: string, modelId: string, signal?: AbortSignal) {
  await assertModelsEnabled(prisma, workspaceId);
  const object = await prisma.configurationObject.findFirst({
    where: { id: modelId, workspaceId, type: "model", deleted: false },
  });
  if (!object) throw new ApiError("Model not found in this workspace", { status: 404 });
  const model = ModelDefinition.parse(object.config);
  const config = await getModelWarehouse(prisma, workspaceId, model.warehouseId);
  const reader = safeReader(config);
  try {
    const timeout = signal ?? AbortSignal.timeout(30_000);
    return {
      columns:
        model.nestedObjects === "leaveAsIs"
          ? await reader.columns(model.query, timeout)
          : (await previewModelRows(reader, model.query, model.nestedObjects, timeout)).columns,
    };
  } catch (e) {
    throw new ApiError(warehouseErrorMessage(e, config, "Could not load model columns."), {
      status: 400,
    });
  } finally {
    await reader.close();
  }
}

export async function previewModel(
  prisma: PrismaClient,
  workspaceId: string,
  warehouseId: string,
  query: string,
  signal?: AbortSignal,
  nestedObjects: ModelDefinition["nestedObjects"] = "leaveAsIs"
) {
  await assertModelsEnabled(prisma, workspaceId);
  const config = await getModelWarehouse(prisma, workspaceId, warehouseId);
  try {
    getWarehouseSqlDialect(config.destinationType).validateQuery(query);
  } catch (e) {
    throw new ApiError(warehouseErrorMessage(e, config, "Invalid model query."), { status: 400 });
  }
  const reader = safeReader(config);
  try {
    return await previewModelRows(reader, query, nestedObjects, signal ?? AbortSignal.timeout(30_000));
  } catch (e) {
    throw new ApiError(warehouseErrorMessage(e, config, "Preview failed."), { status: 400 });
  } finally {
    await reader.close();
  }
}

export async function guardModelReferences(prisma: ModelDb, workspaceId: string, id: string, type: string) {
  if (type === "destination") {
    const models = await prisma.configurationObject.count({
      where: { workspaceId, type: "model", deleted: false, config: { path: ["warehouseId"], equals: id } },
    });
    if (models)
      throw new ApiError(`Warehouse is referenced by ${models} model(s). Delete or reassign those models first.`, {
        status: 409,
      });
  }
  if (type === "model" || type === "destination") {
    const links = await prisma.configurationObjectLink.count({
      where: { workspaceId, deleted: false, type: "reverse-sync", OR: [{ fromId: id }, { toId: id }] },
    });
    if (links) throw new ApiError("Object is referenced by a reverse sync. Remove that sync first.", { status: 409 });
  }
}

/** Saved reverse delivery configuration is immutable, including the model's warehouse credentials. */
export async function guardReverseDeliveryChanges(prisma: ModelDb, workspaceId: string, id: string, type: string) {
  if (type !== "model" && type !== "destination") return;
  const links = await prisma.configurationObjectLink.count({
    where: {
      workspaceId,
      type: "reverse-sync",
      deleted: false,
      OR:
        type === "model"
          ? [{ fromId: id }]
          : [{ toId: id }, { from: { workspaceId, type: "model", config: { path: ["warehouseId"], equals: id } } }],
    },
  });
  if (links)
    throw new ApiError(
      "Configuration is bound to a reverse sync. Remove that sync before changing its delivery configuration.",
      { status: 409 }
    );
}
