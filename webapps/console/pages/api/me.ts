import { NextApiRequest, NextApiResponse } from "next";
import { getUser, isPlatformAdmin, verifyAccess } from "../../lib/api";
import { getRequestHost, getTopLevelDomain } from "../../lib/server/origin";
import { db } from "../../lib/server/db";
import { getServerLog } from "../../lib/server/log";
import { getUserPreferenceService } from "../../lib/server/user-preferences";
import { SessionUser } from "../../lib/schema";
import { getServerEnv } from "../../lib/server/serverEnv";
import { ApiError } from "../../lib/shared/errors";

const log = getServerLog("me");

const serverEnv = getServerEnv();
const allowedOrigins = serverEnv.ALLOWED_API_ORIGINS || "*.[originTopLevelDomain],[originTopLevelDomain]";

function getMatcher(mask: string): (test: string) => boolean {
  if (mask.startsWith("*")) {
    const suffix = mask.substring(1);
    return (test: string) => {
      log.atDebug().log(`Matching ${mask} (suffix: ${suffix}) with ${test} - wildcard`);
      return test.toLowerCase().trim().endsWith(suffix.toLowerCase().trim());
    };
  } else {
    return (test: string) => {
      log.atDebug().log(`Matching ${mask} with ${test}`);
      return test.toLowerCase().trim() === mask.toLowerCase().trim();
    };
  }
}

function handleCors(requestDomain: string, origin: string | undefined, res: NextApiResponse) {
  if (!origin) {
    //pass
    return;
  }
  const originHost = origin.replaceAll("http://", "").replaceAll("https://", "").split(":")[0];
  const topLevelDomain = getTopLevelDomain(requestDomain);
  const compiledMasks = allowedOrigins
    .split(",")
    .map(mask => mask.replaceAll("[originTopLevelDomain]", topLevelDomain));
  if (!compiledMasks.map(getMatcher).find(matcher => matcher(originHost))) {
    // Rejecting a disallowed origin is this endpoint working, not a fault: /api/me
    // answers with credentials, so the allow-list is what stops an arbitrary page
    // reading a signed-in user's identity. Logged at warn so it stays greppable
    // without counting towards console's error rate.
    log
      .atWarn()
      .log(
        `CORS error - origin ${origin} is not allowed. Masks: ${allowedOrigins} (compiled: ${compiledMasks}), request domain: ${requestDomain}, top level domain: ${topLevelDomain}`
      );
    res.status(403).send(`Origin ${origin} is not allowed`);
  } else {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, baggage, sentry-trace");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
}

async function getWorkspaces(user: SessionUser) {
  const internalUserId = user.internalId;
  // a key limited to one workspace or a role is not a platform admin here
  if (await isPlatformAdmin(user)) {
    return await db.prisma().workspace.findMany({ where: { deleted: false } });
  }
  return (
    await db.prisma().workspaceAccess.findMany({ where: { userId: internalUserId }, include: { workspace: true } })
  )
    .map(res => res.workspace)
    .filter(w => !w.deleted);
}

async function getLastWorkspace(user: SessionUser) {
  // An account that is not linked yet has no internalId, and so no preferences: the caller still gets its identity, without the hint.
  if (!user.internalId) return undefined;
  const pref = await getUserPreferenceService(db.prisma()).getPreferences({ userId: user.internalId });
  if (pref?.lastUsedWorkspaceId) {
    // The preference belongs to the account, not to the credential: a limited key of an admin who last visited a workspace they are
    // not a member of is not pointed to it, because following the pointer would only answer 403.
    try {
      await verifyAccess(user, pref.lastUsedWorkspaceId);
    } catch (e) {
      if (e instanceof ApiError) return undefined;
      throw e;
    }
    return {
      id: pref.lastUsedWorkspaceId,
      slug:
        (await db.prisma().workspace.findUnique({ where: { id: pref?.lastUsedWorkspaceId } }))?.slug ||
        pref.lastUsedWorkspaceId,
    };
  }
  return undefined;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const [hostname] = getRequestHost(req).split(":");
  handleCors(hostname, req.headers.origin, res);
  const user = await getUser(res, req, true);
  if (!user) {
    res.send({ auth: false });
  } else {
    res.send({
      auth: true,
      user: user,
      workspaces: req.query.workspaces === "true" ? await getWorkspaces(user) : undefined,
      lastUsedWorkspace: req.query.lastWorkspace === "true" ? await getLastWorkspace(user) : undefined,
    });
  }
}
