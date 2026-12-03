import { SessionUser } from "../schema";
import { NextApiRequest } from "next";

import admin from "firebase-admin";
import * as JSON5 from "json5";
import { getErrorMessage, getSingleton, requireDefined, Singleton } from "juava";
import { getServerLog } from "./log";
import { getServerEnv } from "./serverEnv";
import { getRequestHost } from "./origin";
import { serialize } from "cookie";
import { impersonationState } from "../shared/impersonation";

const log = getServerLog("firebase-server");

export type FirebaseOptions = {
  admin: any;
  client: any;
};

function parseEnv(envName: string, serverEnv: ReturnType<typeof getServerEnv>) {
  try {
    return JSON5.parse(serverEnv[envName as keyof typeof serverEnv] as string);
  } catch (e) {
    throw new Error(`env ${envName} is not a valid JSON: ${getErrorMessage(e)}`, e as Error);
  }
}

export function getFirebaseOptions(): FirebaseOptions | undefined {
  if (!isFirebaseEnabled()) {
    return undefined;
  }
  const serverEnv = getServerEnv();
  if (serverEnv.FIREBASE_AUTH) {
    return parseEnv("FIREBASE_AUTH", serverEnv);
  } else {
    return {
      admin: parseEnv("FIREBASE_ADMIN", serverEnv),
      client: parseEnv("FIREBASE_CLIENT_CONFIG", serverEnv),
    };
  }
}

export function requireFirebaseOptions(): FirebaseOptions {
  return requireDefined(getFirebaseOptions(), `no env - FIREBASE_AUTH or FIREBASE_ADMIN and FIREBASE_CLIENT_CONFIG`);
}

export function isFirebaseEnabled(): boolean {
  const serverEnv = getServerEnv();
  return !!(serverEnv.FIREBASE_AUTH || (serverEnv.FIREBASE_ADMIN && serverEnv.FIREBASE_CLIENT_CONFIG));
}

export function isGithubEnabled(): boolean {
  const serverEnv = getServerEnv();
  return !!(serverEnv.GITHUB_CLIENT_ID && serverEnv.GITHUB_CLIENT_SECRET);
}

const bearerPrefix = "bearer ";

const firebaseService: Singleton<admin.app.App | undefined> = getSingleton("firebase-service", () => {
  return isFirebaseEnabled()
    ? admin.initializeApp({
        credential: admin.credential.cert(requireFirebaseOptions().admin),
      })
    : undefined;
});

export function firebase(): admin.app.App {
  if (!isFirebaseEnabled()) {
    throw new Error(`firebase() is not available, no env - FIREBASE_AUTH or FIREBASE_ADMIN and FIREBASE_CLIENT_CONFIG`);
  }
  return requireDefined(firebaseService(), `Something went wrong, firebaseService is not initialized`);
}

export const firebaseAuthCookieName = "jitsu-auth";

const normalizeDomain = (d?: string) => d?.replace(/^\./, "").toLowerCase();

/**
 * The request host as a cookie `Domain` value: first X-Forwarded-Host hop, port
 * stripped. Returns undefined when the host is not a valid cookie domain
 * (bracketed IPv6, malformed proxy headers) so callers fall back to a host-only
 * cookie rather than 500-ing — validated via the same serialize() that would
 * otherwise throw.
 */
function getRequestCookieHost(req: NextApiRequest): string | undefined {
  const host = getRequestHost(req)?.split(",")[0]?.trim().split(":")[0];
  if (!host) {
    return undefined;
  }
  try {
    serialize(firebaseAuthCookieName, "", { domain: host });
    return host;
  } catch {
    return undefined;
  }
}

/**
 * Domain for the Firebase auth cookie.
 *
 * - AUTH_COOKIE_DOMAIN set (e.g. "jitsu.com") → scope the cookie to that parent
 *   domain so sibling apps (e.g. a marketing site) share the logged-in session.
 * - Unset (default) → the request host, giving a `Domain=<host>` cookie that —
 *   like the original behaviour — is shared with that host's subdomains.
 *
 * Returns undefined only when the host can't be parsed into a valid cookie
 * domain; callers then omit `Domain` entirely (host-only) instead of failing.
 * The set and clear paths must use the same value.
 */
export function getAuthCookieDomain(req: NextApiRequest): string | undefined {
  return getServerEnv().AUTH_COOKIE_DOMAIN || getRequestCookieHost(req);
}

/**
 * Evict the legacy host-scoped auth cookie — only when AUTH_COOKIE_DOMAIN is set.
 *
 * Builds before AUTH_COOKIE_DOMAIN set the cookie with an explicit
 * `Domain=<request host>` attribute (e.g. `Domain=use.jitsu.com`). Once
 * AUTH_COOKIE_DOMAIN widens the canonical cookie to a parent domain
 * (`Domain=jitsu.com`), that host-scoped copy becomes a different, orphaned jar
 * entry: both are sent on the console host, the stale one is ordered first, and
 * the resulting 401 can't be cleared by re-login or the (parent-domain) logout.
 * This returns a Max-Age=0 Set-Cookie that deletes it on the next login/logout.
 *
 * Returns undefined when AUTH_COOKIE_DOMAIN is unset (the canonical cookie is
 * already `Domain=<host>`, so it overwrites the legacy entry in place — nothing
 * to clear), or when the legacy scope coincides with AUTH_COOKIE_DOMAIN (console
 * served at the parent domain — clearing it would clobber the cookie just set).
 */
export function clearLegacyHostAuthCookie(req: NextApiRequest, opts: { secure: boolean }): string | undefined {
  const canonicalDomain = getServerEnv().AUTH_COOKIE_DOMAIN || undefined;
  if (!canonicalDomain) {
    return undefined;
  }
  const legacyDomain = getRequestCookieHost(req);
  // Compare with leading dot stripped + lowercased: browsers treat
  // Domain=.example.com and Domain=example.com as the same cookie (RFC 6265
  // ignores the leading dot), so raw equality could miss the clobber.
  if (!legacyDomain || normalizeDomain(legacyDomain) === normalizeDomain(canonicalDomain)) {
    return undefined;
  }
  return serialize(firebaseAuthCookieName, "", {
    maxAge: 0,
    httpOnly: true,
    secure: opts.secure,
    path: "/",
    domain: legacyDomain,
  });
}

/**
 * Set-Cookie values that remove this browser's auth cookie. Name, path and domain must all match create-session, or the real
 * cookie won't be cleared. When AUTH_COOKIE_DOMAIN is set it also removes a legacy host-scoped copy (see
 * clearLegacyHostAuthCookie), which the parent-domain clear misses.
 */
export function clearAuthCookieHeaders(req: NextApiRequest, opts: { secure: boolean }): string[] {
  const domain = getAuthCookieDomain(req);
  const headers = [
    serialize(firebaseAuthCookieName, "", {
      maxAge: 0,
      httpOnly: true,
      secure: opts.secure,
      path: "/",
      ...(domain ? { domain } : {}),
    }),
  ];
  const legacyClear = clearLegacyHostAuthCookie(req, opts);
  if (legacyClear) {
    headers.push(legacyClear);
  }
  return headers;
}

export type FirebaseToken = { idToken: string; cookieToken?: never } | { idToken?: never; cookieToken: string };

export function getFirebaseToken(req: NextApiRequest): FirebaseToken | undefined {
  if (req.headers.authorization && req.headers.authorization.toLowerCase().indexOf(bearerPrefix) === 0) {
    return { idToken: req.headers.authorization.substring(bearerPrefix.length) };
  } else if (req.cookies[firebaseAuthCookieName]) {
    return { cookieToken: req.cookies[firebaseAuthCookieName] };
  } else {
    return undefined;
  }
}

/**
 * Count how many `jitsu-auth` cookies the request actually carries. `req.cookies`
 * collapses duplicate names to the first occurrence, so it can't reveal the
 * duplicate-cookie condition that causes a stale copy to win — only the raw
 * Cookie header can. A count > 1 means two scoped copies coexist (e.g. a legacy
 * Domain=<host> cookie alongside a Domain=<AUTH_COOKIE_DOMAIN> one), which makes
 * the browser send the stale one first. Counts only — never the values, which
 * are bearer session credentials.
 */
export function countAuthCookies(req: NextApiRequest): number {
  const raw = req.headers.cookie;
  if (!raw) {
    return 0;
  }
  return raw.split(";").filter(pair => pair.trim().startsWith(`${firebaseAuthCookieName}=`)).length;
}

/**
 * Request context for auth-failure logs — enough to correlate a 401 with the
 * request without cross-referencing the gateway access logs, plus the
 * duplicate-cookie signal. Contains no secrets.
 */
function authLogContext(req: NextApiRequest): string {
  return `method=${req.method} path=${req.url} host=${getRequestHost(req)} jitsuAuthCookies=${countAuthCookies(req)}`;
}

export async function linkFirebaseUser(firebaseId: string, internalId: string) {
  await firebase().auth().setCustomUserClaims(firebaseId, { internalId });
}

export const sessionLifetimeMs = 60 * 60 * 24 * 5 * 1000;

export async function createSessionCookie(
  idToken: string,
  expiresIn: number = sessionLifetimeMs
): Promise<{ cookie; expiresIn }> {
  const cookie = await firebase().auth().createSessionCookie(idToken, { expiresIn });
  return { cookie, expiresIn };
}

export async function signOut(firebaseUserId: string): Promise<void> {
  await firebase().auth().revokeRefreshTokens(firebaseUserId);
}

/**
 * JITSU-018: an email+password account whose address is not verified must not
 * receive server-side access. OAuth providers (Google / GitHub) verify the
 * address themselves, so the check is scoped to the `password` sign-in provider.
 * Server-side counterpart of the client gate in firebase-client.tsx.
 *
 * Fail closed: for a `password` account we require `email_verified === true`, so a
 * token that omits the claim is treated as unverified rather than admitted (kept in
 * lockstep with jitsu-cloud-billing's `isUnverifiedPasswordAccount`).
 */
export function isUnverifiedPasswordAccount(decoded: admin.auth.DecodedIdToken): boolean {
  return decoded.firebase?.sign_in_provider === "password" && decoded.email_verified !== true;
}

/**
 * The account lookup of getFirebaseUser failed for a reason other than a missing account (a timeout, a transport error, an
 * outage). A distinct type, so that a caller which answers "not signed in" for it (/api/me) does not depend on how the Admin
 * SDK spells its error codes, and does not catch failures that come from elsewhere, such as the database.
 */
export class FirebaseLookupError extends Error {
  constructor(readonly original: unknown) {
    super(`Firebase account lookup failed: ${getErrorMessage(original)}`, { cause: original });
    this.name = "FirebaseLookupError";
  }
}

/**
 * JITSU-297: why a verified Firebase session must still be refused, from the user record. Signing out calls
 * revokeRefreshTokens, which sets tokensValidAfterTime; a session cookie or ID token is valid only if its auth_time is not
 * older than that, and only while the account is enabled. The Admin SDK's own `checkRevoked` makes exactly this comparison,
 * but fetches the user record a second time; getFirebaseUser fetches it anyway, so the rule is applied to that record.
 * Fails closed when a revocation exists and the token has no auth_time.
 */
export function sessionRejection(
  decoded: Pick<admin.auth.DecodedIdToken, "auth_time">,
  user: Pick<admin.auth.UserRecord, "disabled" | "tokensValidAfterTime">
): "disabled" | "revoked" | undefined {
  if (user.disabled) {
    return "disabled";
  }
  if (user.tokensValidAfterTime) {
    const validSince = new Date(user.tokensValidAfterTime).getTime();
    if (typeof decoded.auth_time !== "number" || decoded.auth_time * 1000 < validSince) {
      return "revoked";
    }
  }
  return undefined;
}

export async function getFirebaseUser(req: NextApiRequest): Promise<SessionUser | undefined> {
  const authToken = getFirebaseToken(req);
  if (!authToken) {
    // No bearer token and no auth cookie. This is routine for any anonymous hit
    // on an auth:true route (logged-out browsing, pre-sign-in load, bots), so
    // keep it at debug to avoid log spam — a *failed* cookie below is the real
    // anomaly and is logged at warn.
    log.atDebug().log(`Firebase auth missing — no token or session cookie (${authLogContext(req)})`);
    return undefined;
  }
  //make sure service is initialized
  await firebaseService.waitInit();

  let decodedIdToken;
  try {
    decodedIdToken = authToken.idToken
      ? await firebase().auth().verifyIdToken(authToken.idToken)
      : await firebase()
          .auth()
          .verifySessionCookie(authToken.cookieToken as string);
  } catch (e) {
    // Context lets a single line explain the 401 (which route, host) and flags
    // the duplicate-cookie case (jitsuAuthCookies>1) that makes a stale copy win.
    log
      .atWarn()
      .withCause(e)
      .log(`Failed to verify firebase token: ${getErrorMessage(e)} (${authLogContext(req)})`);
    return;
  }

  // JITSU-018: reject an unverified email+password account even if the
  // client-side gate was bypassed — no session, no internal user.
  if (isUnverifiedPasswordAccount(decodedIdToken)) {
    log.atWarn().log(`Rejecting unverified email+password account: ${decodedIdToken.email}`);
    return undefined;
  }

  let user: admin.auth.UserRecord;
  try {
    user = await firebase().auth().getUser(decodedIdToken.uid);
  } catch (e: any) {
    // An unexpired cookie of a deleted account still verifies. It is a signed-out request, as /api/me answered before the
    // lookup moved out of the SDK's own verification; any other failure of the lookup stays an error.
    if (e?.code === "auth/user-not-found") {
      log.atWarn().log(`Firebase account ${decodedIdToken.uid} not found, treating the session as signed out`);
      return undefined;
    }
    throw new FirebaseLookupError(e);
  }

  // JITSU-297: signing out or disabling the account ends the session on every route, not only where the SDK flag was passed
  const rejection = sessionRejection(decodedIdToken, user);
  if (rejection) {
    log.atWarn().log(`Rejecting ${rejection} Firebase session of ${decodedIdToken.uid} (${authLogContext(req)})`);
    return undefined;
  }

  // An admin "become" session lasts one hour from its sign-in. create-session caps the cookie it mints, but a cookie or an
  // ID token that outlives that hour (a refresh token keeps minting ID tokens) is refused here on every request. Logging out
  // of such a session does not revoke the account's tokens, because that would sign the customer out everywhere.
  const imp = impersonationState(decodedIdToken);
  if (imp.impersonated && imp.expired) {
    log.atWarn().log(`Rejecting expired impersonation session of ${decodedIdToken.uid} (${authLogContext(req)})`);
    return undefined;
  }

  const email = requireDefined(
    decodedIdToken.email,
    `Malformed firebase token, email is not set: ${JSON.stringify(decodedIdToken)}`
  );
  return {
    name: user.displayName || email,
    email,
    image: decodedIdToken.picture,
    loginProvider: "firebase" + "/" + decodedIdToken.firebase.sign_in_provider,
    externalId: decodedIdToken.uid,
    internalId: decodedIdToken.internalId,
    externalUsername: email,
    authType: "firebase",
    // the claim admin/become puts on the custom token; it is on the ID token and on the session cookie made from it
    impersonatedBy: typeof decodedIdToken.impersonatedBy === "string" ? decodedIdToken.impersonatedBy : undefined,
  };
}
