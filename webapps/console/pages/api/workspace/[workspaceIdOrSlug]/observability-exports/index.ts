import { requireFound } from "../../../../../lib/shared/errors";
import { createRoute, verifyAccess, verifyAccessWithRole } from "../../../../../lib/api";
import { z } from "zod";
import { db } from "../../../../../lib/server/db";
import {
  containsMaskedHeaderValues,
  defaultObservabilityExportsSettings,
  maskObservabilityExportsSettings,
  observabilityExportsNamespace,
  ObservabilityExportsSettings,
  unmaskObservabilityExportsSettings,
} from "../../../../../lib/shared/observability-exports";
import { workspaceAuditLog } from "../../../../../lib/server/audit-log";
import { ApiError } from "../../../../../lib/shared/errors";

async function getWorkspace(workspaceIdOrSlug: string) {
  return requireFound(
    await db.prisma().workspace.findFirst({ where: { OR: [{ id: workspaceIdOrSlug }, { slug: workspaceIdOrSlug }] } }),
    `Workspace ${workspaceIdOrSlug} not found`
  );
}

async function getStoredSettings(workspaceId: string) {
  // (workspaceId, namespace) has no unique constraint, so concurrent creates can
  // leave duplicate rows (same race as data-retention). Read the freshest row
  // deterministically; PUT heals by updating it and deleting the rest
  const rows = await db.prisma().workspaceOptions.findMany({
    where: { workspaceId, namespace: observabilityExportsNamespace },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  const row = rows[0];
  const parsed = row ? ObservabilityExportsSettings.safeParse(row.value) : undefined;
  return {
    row,
    staleRows: rows.slice(1),
    settings: parsed?.success ? parsed.data : defaultObservabilityExportsSettings,
  };
}

export default createRoute()
  .GET({
    auth: true,
    query: z.object({ workspaceIdOrSlug: z.string() }),
    result: ObservabilityExportsSettings,
  })
  .handler(async ({ query: { workspaceIdOrSlug }, user }) => {
    const workspace = await getWorkspace(workspaceIdOrSlug);
    await verifyAccess(user, workspace.id);
    const { settings } = await getStoredSettings(workspace.id);
    return maskObservabilityExportsSettings(settings);
  })
  .PUT({
    auth: true,
    query: z.object({ workspaceIdOrSlug: z.string() }),
    body: ObservabilityExportsSettings,
    result: ObservabilityExportsSettings,
  })
  .handler(async ({ query: { workspaceIdOrSlug }, user, body, req }) => {
    const workspace = await getWorkspace(workspaceIdOrSlug);
    await verifyAccessWithRole(user, workspace.id, "editEntities");
    const { row, staleRows, settings: stored } = await getStoredSettings(workspace.id);
    const requested = ObservabilityExportsSettings.parse(body);
    // Masked header values resolve to the stored secrets, and stored secrets may only travel to the stored endpoint
    // (the test route applies the same rule): an editor must not be able to point them at an endpoint of their own
    if (containsMaskedHeaderValues(requested) && requested.endpoint !== stored.endpoint) {
      throw new ApiError(
        "The endpoint differs from the saved one. Enter the header values again to save a new endpoint.",
        {
          status: 400,
        }
      );
    }
    const newSettings = unmaskObservabilityExportsSettings(requested, stored);
    if (row) {
      await db.prisma().workspaceOptions.update({ where: { id: row.id }, data: { value: newSettings } });
    } else {
      await db.prisma().workspaceOptions.create({
        data: { workspaceId: workspace.id, namespace: observabilityExportsNamespace, value: newSettings },
      });
    }
    if (staleRows.length > 0) {
      // self-heal duplicates left by concurrent creates
      await db.prisma().workspaceOptions.deleteMany({ where: { id: { in: staleRows.map(r => r.id) } } });
    }
    // audit with header values masked — workspaceAuditLog stores `changes` as passed
    await workspaceAuditLog(
      user,
      workspace.id,
      "updated",
      {
        prevVersion: { observabilityExports: maskObservabilityExportsSettings(stored) },
        newVersion: { observabilityExports: maskObservabilityExportsSettings(newSettings) },
        workspaceName: workspace.name,
      },
      req
    );
    return maskObservabilityExportsSettings(newSettings);
  })
  .toNextApiHandler();
