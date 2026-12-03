import { withAuthRateLimit } from "../../../lib/server/rate-limit/auth";
import { Api, inferUrl, nextJsApiHandler } from "../../../lib/api";
import { z } from "zod";
import {
  clearAuthCookieHeaders,
  clearLegacyHostAuthCookie,
  createSessionCookie,
  firebase,
  firebaseAuthCookieName,
  getAuthCookieDomain,
  isUnverifiedPasswordAccount,
} from "../../../lib/server/firebase-server";
import { ApiError, SESSION_REVOKED } from "../../../lib/shared/errors";
import { SerializeOptions, serialize } from "cookie";
import { getAppEndpoint } from "../../../lib/domains";
import { getServerLog } from "../../../lib/server/log";
import { impersonationCookieLifetimeMs, impersonationState } from "../../../lib/shared/impersonation";

const log = getServerLog("firebase");

export const api: Api = {
  url: inferUrl(__filename),
  POST: {
    auth: false,
    // Minting a session cookie from a Firebase ID token does not touch the
    // console DB — keep sign-in working during maintenance so operators
    // aren't locked out while toggling things.
    allowDuringMaintenance: true,
    types: {
      body: z.object({
        csrfToken: z.string(),
        idToken: z.string(),
      }),
    },
    handle: async ({ req, body, res }) => {
      const { csrfToken, idToken } = body;
      const secure = getAppEndpoint(req).protocol === "https";
      const csrfCookie = req.cookies["fb-csrfToken"];
      if (csrfToken !== csrfCookie) {
        log
          .atError()
          .log(`CSRF cookie (${csrfCookie}) doesn't match provided token ${csrfToken}`, JSON.stringify(req.cookies));
        throw new ApiError("CSRF error", { status: 401 });
      }
      // JITSU-018: never mint a session cookie for an unverified email+password
      // account, even if the client-side gate was bypassed.
      // JITSU-297: a token that was revoked at sign-out, or of a disabled account, must not mint a new 5-day session. The
      // browser gets a 401 with a code it recognizes, so that it signs out and shows the sign-in page, not an error screen.
      // A deleted account is the same case: the revocation check looks the account up, and getFirebaseUser treats it as signed out.
      const decodedIdToken = await firebase()
        .auth()
        .verifyIdToken(idToken, true)
        .catch((e: any) => {
          if (
            e?.code === "auth/id-token-revoked" ||
            e?.code === "auth/user-disabled" ||
            e?.code === "auth/user-not-found"
          ) {
            // The browser signs out locally and cannot clear its httpOnly cookie, which would otherwise stay and cost a
            // Firebase lookup and a warning on every request until the next sign-in.
            res.setHeader("Set-Cookie", clearAuthCookieHeaders(req, { secure }));
            throw new ApiError("The Firebase session was revoked, sign in again", {
              status: 401,
              responseObject: { code: SESSION_REVOKED },
            });
          }
          throw e;
        });
      if (isUnverifiedPasswordAccount(decodedIdToken)) {
        throw new ApiError("Email address is not verified", { status: 403 });
      }
      // auth_time survives token refreshes, so a "become" session cannot be extended past its first hour,
      // and the cookie is cut to what is left of that hour rather than getting a fresh one
      const imp = impersonationState(decodedIdToken);
      if (imp.impersonated && imp.expired) {
        throw new ApiError("Impersonation session expired", { status: 401 });
      }
      let cookieLifetime: number | undefined;
      if (imp.impersonated) {
        cookieLifetime = impersonationCookieLifetimeMs(imp.remainingMs);
        if (cookieLifetime === undefined) {
          // under Firebase's five-minute minimum: the cookie already issued ends by the same deadline
          return { ok: true };
        }
      }
      const { cookie, expiresIn } = await createSessionCookie(idToken, cookieLifetime);

      // Audit logging lives in /api/fb-auth/audit-login which the client
      // calls only at the actual sign-in moment. This endpoint is hit on
      // every cookie mint / refresh — too noisy to audit here.

      // Default: Domain=<request host> (shared with that host's subdomains).
      // AUTH_COOKIE_DOMAIN widens it to a parent domain so sibling subdomains
      // share the session. Falls back to host-only only for unparseable hosts.
      const domain = getAuthCookieDomain(req);
      // Never log the cookie value itself — it's a bearer session credential.
      log.atDebug().log(`Setting firebase auth cookie (domain: ${domain ?? "host-only"}, maxAge: ${expiresIn}ms)`);
      const options: SerializeOptions = {
        // `cookie` takes seconds, expiresIn is milliseconds
        maxAge: Math.floor(expiresIn / 1000),
        httpOnly: true,
        secure,
        path: "/",
        sameSite: "lax",
        // Omit Domain entirely only when the host can't be parsed (host-only).
        ...(domain ? { domain } : {}),
      };
      // When AUTH_COOKIE_DOMAIN is set, also evict any legacy host-scoped
      // (Domain=<request host>) copy left by pre-AUTH_COOKIE_DOMAIN builds;
      // otherwise it lingers and is sent ahead of this fresh parent-domain
      // cookie, keeping the user stuck on the stale 401. No-op when unset.
      const setCookies = [serialize(firebaseAuthCookieName, cookie, options)];
      const legacyClear = clearLegacyHostAuthCookie(req, { secure });
      if (legacyClear) {
        setCookies.push(legacyClear);
      }
      res.setHeader("Set-Cookie", setCookies);

      return { ok: true };
    },
  },
};

export default withAuthRateLimit(nextJsApiHandler(api), { bucket: "session", dbIndependent: true });
