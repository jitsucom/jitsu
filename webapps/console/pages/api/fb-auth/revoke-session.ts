import { assertNotLimitedKey, createRoute } from "../../../lib/api";
import { clearAuthCookieHeaders, signOut } from "../../../lib/server/firebase-server";
import { getAppEndpoint } from "../../../lib/domains";
import { getServerLog } from "../../../lib/server/log";
import { authAuditLog } from "../../../lib/server/audit-log";
import { trackAuthEvent } from "../../../lib/server/telemetry";

const log = getServerLog("firebase");

export default createRoute()
  .GET({ auth: true })
  .handler(async ({ req, body, res, user }) => {
    // revokes every session of the account, so a key limited to a workspace or role may not call it
    assertNotLimitedKey(user);
    // An admin who became this user is signed in as the customer. Revoking refresh tokens is per account, so it would sign
    // the customer out of every tab and device. Only this browser's cookie is cleared, below.
    if (!user.impersonatedBy) {
      await signOut(user.externalId);
    }
    try {
      await authAuditLog(
        { internalId: user.internalId, email: user.email, name: user.name },
        "logout",
        "firebase",
        undefined,
        req
      );
      await trackAuthEvent(
        { internalId: user.internalId, email: user.email, name: user.name, externalId: user.externalId },
        "logout",
        "firebase"
      );
    } catch (err) {
      log
        .atError()
        .withCause(err as Error)
        .log("Failed to record firebase logout audit event");
    }
    const secure = getAppEndpoint(req).protocol === "https";
    res.setHeader("Set-Cookie", clearAuthCookieHeaders(req, { secure }));
  })
  .toNextApiHandler();
