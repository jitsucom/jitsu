import type { PrismaClient } from "@prisma/client";
import { SessionUser } from "../schema";
import { ApiError } from "../shared/errors";
import { verifyAccess } from "../api";

/**
 * API keys and MCP tokens must not be able to mint further keys: a stolen or leaked key would otherwise turn into
 * keys that outlive its revocation, and a scoped key into an unscoped one. Keys are created from a signed-in session.
 */
export function assertCanCreateKey(user: Pick<SessionUser, "authType">): void {
  if (user.authType === "bearer" || user.authType === "mcp") {
    throw new ApiError("API keys can only be created from a signed-in session, not with another API key", {
      status: 403,
    });
  }
}

/**
 * Resolves the workspace a new key is limited to (id or slug) and checks the creating user is a member of it.
 * Returns undefined for an unscoped key.
 *
 * Membership is required also of a platform admin: a key limited to a workspace is not a platform admin (isPlatformAdmin), so it
 * reaches that workspace only through the user's own membership. For a workspace the admin is not a member of, the key would be
 * refused everywhere, including on the workspace it names. An admin who wants to reach every workspace creates a key with neither a
 * workspace limit nor a role limit (a role limit alone also makes a key limited, so it does not reach a workspace the admin is not a
 * member of).
 */
export async function resolveKeyWorkspace(
  prisma: PrismaClient,
  user: SessionUser,
  workspace: string | null | undefined
): Promise<string | undefined> {
  if (!workspace) {
    return undefined;
  }
  const found = await prisma.workspace.findFirst({
    where: { OR: [{ id: workspace }, { slug: workspace }], deleted: false },
    select: { id: true },
  });
  if (!found) {
    throw new ApiError(`Workspace ${workspace} not found`, { status: 404 });
  }
  await verifyAccess(user, found.id);
  const userId = user.internalId;
  if (!userId || (await prisma.workspaceAccess.count({ where: { userId, workspaceId: found.id } })) === 0) {
    throw new ApiError(
      `A key can be limited only to a workspace you are a member of. To reach every workspace as a platform admin, create a key with neither a workspace limit nor a role limit.`,
      { status: 403, responseObject: { workspaceId: found.id } }
    );
  }
  return found.id;
}
