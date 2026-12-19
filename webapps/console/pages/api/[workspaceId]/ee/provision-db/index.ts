import { requireFound } from "../../../../../lib/shared/errors";
import { Api, inferUrl, nextJsApiHandler, verifyAccess, verifyAccessWithRole } from "../../../../../lib/api";
import { z } from "zod";
import { getServerLog } from "../../../../../lib/server/log";
import { assertTrue, rpc } from "juava";
import { eeAuthHeadersOrServiceToken, getEeServerConnection, isEEAvailable } from "../../../../../lib/server/ee";
import { db } from "../../../../../lib/server/db";
import { DestinationConfig } from "../../../../../lib/schema";
import { getConfigObjectType } from "../../../../../lib/schema/config-objects";

const log = getServerLog("provision-db");

export async function findProvisionedDestination(workspaceId) {
  const allDestinations = await db.prisma().configurationObject.findMany({
    where: { workspaceId: workspaceId, type: "destination", deleted: false },
  });

  return allDestinations
    .map(row =>
      DestinationConfig.parse({ ...(row.config as any), workspaceId: row.workspaceId, id: row.id, type: row.type })
    )
    .find(dest => dest.destinationType === "clickhouse" && dest.provisioned === true);
}

export const api: Api = {
  url: inferUrl(__filename),
  GET: {
    auth: true,
    types: {
      query: z.object({
        workspaceId: z.string(),
      }),
      result: z.object({
        provisioned: z.boolean(),
        config: DestinationConfig.optional(),
        destinationId: z.string().optional(),
      }),
    },
    handle: async ({ user, query }) => {
      assertTrue(isEEAvailable(), `EE server URL is not set, DB can't be provisioned`);
      const { workspaceId } = query;
      await verifyAccess(user, workspaceId);
      const provisionedDestination = await findProvisionedDestination(workspaceId);
      // Any member may ask whether the workspace has a provisioned database, but the raw config holds its password: give
      // the same filtered view as the config routes (a provisioned destination is cut down to its name and flag). The
      // credentials come from the /credentials route, which needs editEntities.
      return provisionedDestination
        ? {
            provisioned: true,
            destinationId: provisionedDestination.id,
            config: await getConfigObjectType("destination").outputFilter(provisionedDestination),
          }
        : { provisioned: false };
    },
  },
  POST: {
    auth: true,
    types: {
      query: z.object({
        workspaceId: z.string(),
      }),
      result: z.object({
        destinationId: z.string(),
        config: DestinationConfig.optional(),
      }),
    },
    handle: async ({ user, query, req }) => {
      assertTrue(isEEAvailable(), `EE server URL is not set, DB can't be provisioned`);
      const { workspaceId } = query;
      await verifyAccessWithRole(user, workspaceId, "editEntities");
      const provisionedDestination = await findProvisionedDestination(workspaceId);

      if (provisionedDestination) {
        return { destinationId: provisionedDestination.id, config: provisionedDestination };
      }
      const workspace = requireFound(
        await db.prisma().workspace.findUnique({ where: { id: workspaceId } }),
        `Workspace ${workspaceId} not found`
      );

      const { host } = getEeServerConnection();
      const provisionedDbCredentials = await rpc(`${host}api/provision-db`, {
        method: "GET",
        query: { workspaceId, slug: workspace.slug || workspace.id },
        headers: {
          "Content-Type": "application/json",
          // Forward the caller's Firebase cookie only when they were
          // authenticated by Firebase; bearer/OIDC/NextAuth go via the
          // service token regardless of any cookie they may have attached.
          ...eeAuthHeadersOrServiceToken(req, user),
        },
      });
      const provisionedDb = await db.prisma().configurationObject.create({
        data: {
          workspaceId,
          type: "destination",
          config: {
            name: "Provisioned Clickhouse",
            destinationType: "clickhouse",
            provisioned: true,
            ...provisionedDbCredentials,
          },
        },
      });
      return {
        destinationId: provisionedDb.id,
        config: {
          id: provisionedDb.id,
          type: provisionedDb.type,
          workspaceId: provisionedDb.workspaceId,
          ...(provisionedDb.config as any),
        },
      };
    },
  },
};

export default nextJsApiHandler(api);
