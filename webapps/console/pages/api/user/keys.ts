import { Api, assertNotLimitedKey, inferUrl, nextJsApiHandler } from "../../../lib/api";
import { ApiError } from "../../../lib/shared/errors";
import { ApiKey, inferTokenTypeFromId } from "../../../lib/schema";
import { z } from "zod";
import { db } from "../../../lib/server/db";
import { hint, randomId } from "juava";
import { createHash } from "juava";
import { mcpServer } from "../../../lib/server/mcp-server";
import { WorkspaceRolesZodType } from "../../../lib/workspace-roles";
import { assertCanCreateKey, resolveKeyWorkspace } from "../../../lib/server/key-creation";
import { assertCliKeyExpiry, cliKeyExpiryLimit, CLI_KEY_TYPE } from "../../../lib/shared/cli-key-lifetime";

const CreateKeyBody = z.object({
  name: z.string().optional(),
  type: z.string().optional(),
  // ISO date or null. If null/missing → never expires.
  expiresAt: z.coerce.date().nullish(),
  // Workspace id or slug. When set, the key works only in that workspace.
  workspaceId: z.string().nullish(),
  // Highest role the key may act with. Never raises the user's own role.
  role: WorkspaceRolesZodType.nullish(),
});

const api: Api = {
  url: inferUrl(__filename),
  GET: {
    auth: true,
    types: {
      result: z.array(ApiKey),
    },
    handle: async ({ user }) => {
      assertNotLimitedKey(user);
      const rows = await db.prisma().userApiToken.findMany({
        where: { userId: user.internalId },
        select: {
          id: true,
          hint: true,
          createdAt: true,
          lastUsed: true,
          type: true,
          name: true,
          expiresAt: true,
          workspaceId: true,
          role: true,
          oauthClient: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
      });
      // Flatten the relation into a single field so the wire shape stays flat.
      return rows.map(({ oauthClient, ...rest }) => ({
        ...rest,
        mcpClientName: oauthClient?.name ?? null,
      }));
    },
  },
  POST: {
    auth: true,
    types: {
      body: CreateKeyBody,
      result: ApiKey,
    },
    handle: async ({ user, body }) => {
      assertCanCreateKey(user);
      // A CLI key created here gets the same expiry rule as one from /api/user/cli-key: 90 days unless shorter.
      const now = new Date();
      const expiresAt = body.type === CLI_KEY_TYPE ? body.expiresAt ?? cliKeyExpiryLimit(now) : body.expiresAt ?? null;
      assertCliKeyExpiry(body.type, now, expiresAt);
      const workspaceId = await resolveKeyWorkspace(db.prisma(), user, body.workspaceId);
      const plaintext = randomId({ digits: 32, strongRandom: true });
      const id = randomId(32);
      const created = await db.prisma().userApiToken.create({
        data: {
          id,
          userId: user.internalId,
          hint: hint(plaintext),
          hash: createHash(plaintext),
          type: body.type ?? "api",
          name: body.name ?? null,
          // The same instant the expiry limit was computed from, so the stored row and the limit agree.
          createdAt: now,
          expiresAt,
          workspaceId: workspaceId ?? null,
          role: body.role ?? null,
        },
      });
      return {
        id: created.id,
        plaintext,
        hint: created.hint,
        createdAt: created.createdAt,
        lastUsed: created.lastUsed,
        type: created.type,
        name: created.name,
        expiresAt: created.expiresAt,
        workspaceId: created.workspaceId,
        role: created.role,
      };
    },
  },
  PATCH: {
    auth: true,
    types: {
      query: z.object({ id: z.string() }),
      body: z.object({
        name: z.string().nullish(),
        // ISO date, null, or omitted. Null = clear (never expires); omitted = leave alone.
        expiresAt: z.coerce.date().nullish(),
      }),
      result: ApiKey,
    },
    handle: async ({ user, query, body }) => {
      assertNotLimitedKey(user);
      const existing = await db.prisma().userApiToken.findUnique({ where: { id: query.id } });
      if (!existing || existing.userId !== user.internalId) {
        throw new ApiError(`Key not found`, { status: 404 });
      }
      // `expiresAt` is tri-state on the wire: present-as-Date sets, present-as-null
      // clears, missing leaves the column alone. Same for `name`.
      const data: { name?: string | null; expiresAt?: Date | null } = {};
      if (Object.prototype.hasOwnProperty.call(body, "name")) data.name = body.name ?? null;
      if (Object.prototype.hasOwnProperty.call(body, "expiresAt")) {
        data.expiresAt = body.expiresAt ?? null;
        // A CLI key cannot be made to never expire, or to outlive its maximum lifetime. Older CLI keys have no stored
        // type; resolve it from the id the same way authentication does.
        assertCliKeyExpiry(existing.type ?? inferTokenTypeFromId(existing.id), existing.createdAt, data.expiresAt);
      }
      // MCP-aware update: a grant whose expiry is edited keeps its replay history in step with it (see oauth.ts).
      const updated = await mcpServer.updateUserApiTokenWithMcpHistory(query.id, data);
      return {
        id: updated.id,
        hint: updated.hint,
        createdAt: updated.createdAt,
        lastUsed: updated.lastUsed,
        type: updated.type,
        name: updated.name,
        expiresAt: updated.expiresAt,
        workspaceId: updated.workspaceId,
        role: updated.role,
        mcpClientName: updated.oauthClient?.name ?? null,
      };
    },
  },
  DELETE: {
    auth: true,
    types: {
      query: z.object({ id: z.string() }),
      result: z.object({ ok: z.boolean() }),
    },
    handle: async ({ user, query }) => {
      assertNotLimitedKey(user);
      const existing = await db.prisma().userApiToken.findUnique({ where: { id: query.id } });
      if (!existing || existing.userId !== user.internalId) {
        throw new ApiError(`Key not found`, { status: 404 });
      }
      // MCP-aware delete: if the row has oauthClientId set, also nukes its
      // OAuthAccessToken rows and the OAuthClient itself. For non-MCP keys
      // this is a plain delete. Single transaction either way.
      await mcpServer.deleteUserApiTokenWithMcpCascade(query.id);
      return { ok: true };
    },
  },
};

export default nextJsApiHandler(api);
