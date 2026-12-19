import { Api, inferUrl, nextJsApiHandler, verifyAccessWithRole } from "../../../../../lib/api";
import { SessionUser, UserWorkspaceRelation } from "../../../../../lib/schema";
import { z } from "zod";
import { assertDefined, randomId } from "juava";
import { db } from "../../../../../lib/server/db";
import { whoamiUrl } from "../../../../../lib/server/whoami";
import { isMailAvailable, sendEmail } from "../../../../../lib/server/mail";
import { ApiError, requireFound } from "../../../../../lib/shared/errors";
import pick from "lodash/pick";
import { branding } from "../../../../../lib/branding";
import { WorkspaceRolesZodType, WorkspaceRoleType } from "../../../../../lib/workspace-roles";
import { membershipAuditLog } from "../../../../../lib/server/audit-log";

async function sendInvitationEmail<Req>(
  email: string,
  currentUser: SessionUser,
  workspaceName: string,
  baseUrl: string,
  token: string
) {
  const link = `${baseUrl}/accept?invite=${token}`;
  await sendEmail({
    to: email,
    subject: `${currentUser.name} has invited you to join ${workspaceName} workspace at ${branding.productName}`,
    html: [
      `<p>${currentUser.name} has invited you to join <b>${workspaceName}</b> workspace in <b>${branding.productName}</b>.</p>`,
      `<p>Accept invitation by clicking on this link <a href="${link}">${link}</a></p>`,
    ].join(``),
  });
}

async function getWorkspace(workspaceIdOrSlug) {
  return await db.prisma().workspace.findFirst({
    where: { OR: [{ id: workspaceIdOrSlug }, { slug: workspaceIdOrSlug }] },
  });
}

const api: Api = {
  url: inferUrl(__filename),
  GET: {
    auth: true,
    types: {
      query: z.object({ workspaceIdOrSlug: z.string() }),
      result: z.array(UserWorkspaceRelation),
    },
    handle: async ({ req, user, query: { workspaceIdOrSlug } }) => {
      assertDefined(user, "user");
      const workspace = await getWorkspace(workspaceIdOrSlug);
      if (!workspace) {
        throw new ApiError(`Workspace '${workspaceIdOrSlug}' not found`, { status: 404 });
      }
      const role = await verifyAccessWithRole(user, workspace.id, "readEntities");
      const currentUsers: UserWorkspaceRelation[] = (
        await db.prisma().workspaceAccess.findMany({
          where: { workspaceId: workspace.id },
          include: { user: true },
          orderBy: { createdAt: "asc" },
        })
      ).map(
        res =>
          ({
            workspaceId: workspace.id,
            user: pick(res.user, "id", "name", "loginProvider", "externalId", "externalUsername", "email"),
            role: res.role || "owner",
          } as UserWorkspaceRelation & { role: string })
      );

      const invitations: UserWorkspaceRelation[] = (
        await db.prisma().invitationToken.findMany({ where: { workspaceId: workspace.id, usedBy: null } })
      ).map(res => ({
        workspaceId: workspace.id,
        invitationLink: role.manageUsers ? `${whoamiUrl(req)}/accept?invite=${res.token}` : undefined,
        invitationEmail: res.email,
        canSendEmail: isMailAvailable(),
        role: (res.role as WorkspaceRoleType) || "owner",
      }));
      return [...currentUsers, ...invitations] as any;
    },
  },
  POST: {
    auth: true,
    types: {
      body: z.object({
        email: z.string(),
        resend: z.boolean().optional(),
        cancel: z.boolean().optional(),
        role: WorkspaceRolesZodType.optional(),
      }),
      query: z.object({ workspaceIdOrSlug: z.string() }),
    },
    handle: async ({ user, req, body, query: { workspaceIdOrSlug } }) => {
      const workspace = requireFound(
        await getWorkspace(workspaceIdOrSlug),
        `Can't find workspace ${workspaceIdOrSlug}`
      );
      await verifyAccessWithRole(user, workspace.id, "manageUsers");
      const existingInvitation = await db.prisma().invitationToken.findFirst({
        where: { email: body.email, workspaceId: workspace.id, usedBy: null },
      });
      if (body.resend) {
        assertDefined(
          existingInvitation,
          () => new ApiError(`invitation for ${body.email} not found`, { status: 404 })
        );
        if (isMailAvailable()) {
          await sendInvitationEmail(body.email, user, workspace.name, whoamiUrl(req), existingInvitation.token);
        }
        return { token: existingInvitation.token };
      } else if (body.cancel) {
        assertDefined(
          existingInvitation,
          () => new ApiError(`invitation for ${body.email} not found`, { status: 404 })
        );
        await db.prisma().invitationToken.delete({ where: { id: existingInvitation.id } });
        return { success: true };
      } else {
        if (existingInvitation) {
          throw new ApiError(`User ${body.email} is already invited`, { status: 409 });
        }
        const token = await db.prisma().invitationToken.create({
          data: {
            email: body.email,
            workspaceId: workspace.id,
            token: randomId({ digits: 12, strongRandom: true }),
            role: body.role || "owner",
          },
        });
        if (isMailAvailable()) {
          await sendInvitationEmail(body.email, user, workspace.name, whoamiUrl(req), token.token);
        }
        await membershipAuditLog(
          user,
          workspace.id,
          "invited",
          { email: body.email },
          { newRole: body.role || "owner" },
          req
        );
        return {
          token: token.token,
          invitationLink: `${whoamiUrl(req)}/accept?invite=${token.token}`,
          canSendEmail: isMailAvailable(),
        };
      }
    },
  },
  DELETE: {
    auth: true,
    types: {
      query: z.object({ email: z.string().optional(), userId: z.string().optional(), workspaceIdOrSlug: z.string() }),
    },
    handle: async ({ user, req, query: { workspaceIdOrSlug, email, userId } }) => {
      const workspace = requireFound(
        await getWorkspace(workspaceIdOrSlug),
        `Can't find workspace ${workspaceIdOrSlug}`
      );
      await verifyAccessWithRole(user, workspace.id, "manageUsers");
      // Reject the no-target form. Without this guard, a malformed DELETE would
      // otherwise emit a `member-removed` audit row (and account-activity
      // alert email) for an action that touched nothing.
      if (!email && !userId) {
        throw new ApiError("Either `email` or `userId` is required", { status: 400 });
      }
      let targetEmail = email;
      let removedCount = 0;
      if (email) {
        const result = await db.prisma().invitationToken.deleteMany({ where: { email, workspaceId: workspace.id } });
        removedCount = result.count;
      } else if (userId) {
        const target = await db.prisma().userProfile.findUnique({ where: { id: userId } });
        targetEmail = target?.email;
        const result = await db.prisma().workspaceAccess.deleteMany({ where: { userId, workspaceId: workspace.id } });
        removedCount = result.count;
      }
      // Only audit when something was actually removed — prevents a flood of
      // false `member-removed` security events from idempotent retries or
      // stale invitation cancels.
      if (removedCount > 0) {
        await membershipAuditLog(user, workspace.id, "removed", { userId, email: targetEmail }, undefined, req);
      }
      return { success: true };
    },
  },
};

export default nextJsApiHandler(api);
