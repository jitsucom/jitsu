import { withAuthRateLimit } from "../../../lib/server/rate-limit/auth";
import { Api, inferUrl, nextJsApiHandler } from "../../../lib/api";
import { clearAuthCookieHeaders, firebaseAuthCookieName, getFirebaseUser } from "../../../lib/server/firebase-server";
import { getAppEndpoint } from "../../../lib/domains";

/**
 * JITSU-297: after create-session rejected a session as revoked, the browser signs out locally and calls this to drop its auth
 * cookie, which script cannot reach (httpOnly). Left in place, the dead cookie would cost a Firebase lookup and a warning on
 * every request until the next sign-in.
 *
 * It is a separate call, and not a header on the 401, because a Set-Cookie delete is applied whatever the browser holds by then:
 * if another tab signed in meanwhile, the delete would remove that tab's fresh cookie. Here the decision is made on the cookie
 * this request carries, so a cookie that still resolves to a user is never cleared, and so is one that cannot be judged (a
 * failed Firebase lookup). It can only remove a cookie the console would refuse anyway.
 */
export const api: Api = {
  url: inferUrl(__filename),
  POST: {
    auth: false,
    // clearing a cookie does not touch the console DB, like the sign-in routes
    allowDuringMaintenance: true,
    handle: async ({ req, res }) => {
      if (!req.cookies[firebaseAuthCookieName]) {
        return { cleared: false };
      }
      let user;
      try {
        user = await getFirebaseUser(req);
      } catch {
        return { cleared: false };
      }
      if (user) {
        return { cleared: false };
      }
      res.setHeader("Set-Cookie", clearAuthCookieHeaders(req, { secure: getAppEndpoint(req).protocol === "https" }));
      return { cleared: true };
    },
  },
};

export default withAuthRateLimit(nextJsApiHandler(api), { bucket: "session", dbIndependent: true });
