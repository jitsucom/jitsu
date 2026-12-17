import { assertNotLimitedKey, createRoute } from "../../../lib/api";
import {
  clearLegacyHostAuthCookie,
  firebaseAuthCookieName,
  getAuthCookieDomain,
  signOut,
} from "../../../lib/server/firebase-server";
import { serialize } from "cookie";
import { getAppEndpoint } from "../../../lib/domains";
import { getServerLog } from "../../../lib/server/log";
import { authAuditLog } from "../../../lib/server/audit-log";
import { trackAuthEvent } from "../../../lib/server/telemetry";

const log = getServerLog("firebase");

export default createRoute()
  .GET({
    auth: true,
    // Signs the user out everywhere, so a link on another site must not be able to trigger it. Not `mutates`: logging
    // out has to keep working during maintenance.
    rejectCrossSite: true,
  })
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
    // Name, path and domain must all match create-session, or the real cookie
    // won't be cleared.
    const domain = getAuthCookieDomain(req);
    const clearCookies = [
      serialize(firebaseAuthCookieName, "", {
        maxAge: 0,
        httpOnly: true,
        secure,
        path: "/",
        ...(domain ? { domain } : {}),
      }),
    ];
    // When AUTH_COOKIE_DOMAIN is set, also clear any legacy host-scoped
    // (Domain=<request host>) copy from pre-AUTH_COOKIE_DOMAIN builds, which the
    // parent-domain clear above misses. No-op when AUTH_COOKIE_DOMAIN is unset.
    const legacyClear = clearLegacyHostAuthCookie(req, { secure });
    if (legacyClear) {
      clearCookies.push(legacyClear);
    }
    res.setHeader("Set-Cookie", clearCookies);
  })
  .toNextApiHandler();
