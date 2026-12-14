import { requireFound } from "../../../../../lib/shared/errors";
import { createRoute, verifyAccess, verifyAccessWithRole } from "../../../../../lib/api";
import { z } from "zod";
import { db } from "../../../../../lib/server/db";
import { defaultDataRetentionSettings } from "../../../../../lib/shared/data-retention";
import merge from "lodash/merge";
import { sendEmail } from "../../../../../lib/server/mail";
import { SessionUser } from "../../../../../lib/schema";
import { getServerEnv } from "../../../../../lib/server/serverEnv";
import { ApiError } from "../../../../../lib/shared/errors";

// The only section this route serves. The segment is not a free choice of stored namespace: other sections have their own
// routes, with their own checks, and must not be reachable here under another spelling of the path.
const SECTIONS = ["data-retention"];
function assertServedSection(section: string) {
  if (!SECTIONS.includes(section)) {
    throw new ApiError("Not found", { status: 404 });
  }
}

async function updateEmailNotification(data: any, workspace, user: SessionUser) {
  const serverEnv = getServerEnv();
  if (serverEnv.ADMIN_EMAIL) {
    await sendEmail({
      to: serverEnv.ADMIN_EMAIL,
      subject: `Retention policy update on ${workspace.slug} has been requested`,
      html: [
        `<p><b>${user.name}</b> has requested retention policy update on workspace <b>${workspace.slug}</b> (<code>${workspace.id}</code>)</p>`,
        `<p>Here's a new policy</p>`,
        `<p><pre><code>${JSON.stringify(data, null, 2)}</code></pre></p>`,
      ].join(``),
    });
  }
}

export default createRoute()
  .GET({ auth: true, query: z.object({ section: z.string(), workspaceIdOrSlug: z.string() }) })
  .handler(async ({ query: { section, workspaceIdOrSlug }, user }) => {
    assertServedSection(section);
    const workspace = requireFound(
      await db
        .prisma()
        .workspace.findFirst({ where: { OR: [{ id: workspaceIdOrSlug }, { slug: workspaceIdOrSlug }] } }),
      `Workspace ${workspaceIdOrSlug} not found`
    );
    await verifyAccess(user, workspace.id);
    return (
      (await db.prisma().workspaceOptions.findFirst({ where: { workspaceId: workspace.id, namespace: section } }))
        ?.value || defaultDataRetentionSettings
    );
  })
  .POST({ auth: true, query: z.object({ section: z.string(), workspaceIdOrSlug: z.string() }) })
  .handler(async ({ query: { section, workspaceIdOrSlug }, user, body }) => {
    assertServedSection(section);
    const workspace = requireFound(
      await db
        .prisma()
        .workspace.findFirst({ where: { OR: [{ id: workspaceIdOrSlug }, { slug: workspaceIdOrSlug }] } }),
      `Workspace ${workspaceIdOrSlug} not found`
    );
    await verifyAccessWithRole(user, workspace.id, "editEntities");
    if (section == "data-retention") {
      (body as any).pendingUpdate = true;
      // Not writable here (JITSU-143): backupRetentionHours drives the GCS
      // event archive's retention enforcement — retention 0 drains the whole
      // archive — and this endpoint merges the body unvalidated. Members set
      // it through the dedicated, validated `backup-retention` route
      // (JITSU-202); deleting it from the body preserves the stored value
      // through the deep merge below.
      delete (body as any).backupRetentionHours;
    }
    const existing = await db.prisma().workspaceOptions.findFirst({
      where: { workspaceId: workspace.id, namespace: section },
    });
    const newValues = merge(existing?.value || defaultDataRetentionSettings, body);
    if (existing) {
      await db.prisma().workspaceOptions.update({
        where: { id: existing.id },
        data: { value: newValues },
      });
    } else {
      await db.prisma().workspaceOptions.create({
        data: { workspaceId: workspace.id, namespace: section, value: newValues },
      });
    }
    if (section === "data-retention") {
      await updateEmailNotification(newValues, workspace, user);
    }
  })

  .toNextApiHandler();
