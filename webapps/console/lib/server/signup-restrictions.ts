import { firebase } from "./firebase-server";
import { getServerEnv } from "./serverEnv";
import { isPersonalEmail } from "../shared/email-domains";
import { isDisposableEmail } from "./disposable-email";
import { getServerLog } from "./log";
import { db } from "./db";

const log = getServerLog("signup");

/**
 * JITSU-70 policy decision (no side effects): should a signup with this email be
 * refused because it comes from a personal domain and a work email is required?
 *
 * The rule is Firebase-only and exempts GitHub (devs often have a personal email
 * tied to their GitHub account). Firebase OAuth paths pass the provider as
 * `firebase/<sign_in_provider>`; the email precheck passes no provider, which is
 * the email/password path (never GitHub) and is always subject to the check.
 */
export function isPersonalEmailSignupBlocked(opts: { email: string; loginProvider?: string | null }): boolean {
  if (!getServerEnv().LIMIT_PERSONAL_EMAILS) {
    return false;
  }
  const provider = opts.loginProvider ?? "";
  if (provider && (!provider.startsWith("firebase/") || provider === "firebase/github.com")) {
    return false;
  }
  return isPersonalEmail(opts.email);
}

/**
 * Disposable (throwaway) email domains are refused for every login provider,
 * GitHub included: unlike a personal address, there is no legitimate reason to
 * sign up with one. Policy decision only, no side effects.
 */
export function isDisposableEmailSignupBlocked(opts: { email: string }): boolean {
  if (!getServerEnv().LIMIT_DISPOSABLE_EMAILS) {
    return false;
  }
  return isDisposableEmail(opts.email);
}

/**
 * Whether a new signup with this email must be refused by either rule. Used by
 * the signup precheck and, through shouldRejectSignupEmail, by the new-profile paths.
 */
export function isSignupEmailBlocked(opts: { email: string; loginProvider?: string | null }): boolean {
  return isPersonalEmailSignupBlocked(opts) || isDisposableEmailSignupBlocked(opts);
}

/**
 * Enforcement at a new-profile path (create-user, the init-user remediation
 * branch). When the signup must be rejected it deletes the orphaned Firebase
 * account so nothing lingers without a Jitsu profile and the user can retry
 * cleanly with a work email, then returns true. The caller surfaces the refusal.
 */
export async function shouldRejectSignupEmail(user: {
  email: string;
  loginProvider?: string | null;
  externalId?: string | null;
  internalId?: string | null;
}): Promise<boolean> {
  if (!isSignupEmailBlocked(user)) {
    return false;
  }
  // Never reject a returning user. An existing account that lost its internalId
  // custom claim (claim reset / migration) still has a Jitsu profile and must be
  // relinked, not deleted. Match any Firebase-provider row for this externalId:
  // create-user stores `firebase`, init-user recovery stores `firebase/<provider>`.
  // Only Firebase principals get this lookup and the account cleanup: for any other
  // provider (e.g. an OIDC session reaching init-user) the externalId is not a
  // Firebase UID, so deleting by it could remove an unrelated Firebase account.
  if (user.externalId && (user.loginProvider ?? "").startsWith("firebase")) {
    const existing = await db
      .prisma()
      .userProfile.findFirst({ where: { externalId: user.externalId, loginProvider: { startsWith: "firebase" } } });
    if (existing) {
      return false;
    }
    // Truly new — delete the orphaned Firebase account so nothing lingers
    // without a Jitsu profile and the user can retry with a work email. Never
    // for a linked identity (internalId claim set, e.g. init-user after a
    // database restore): that account belongs to a returning user.
    if (!user.internalId) {
      try {
        await firebase().auth().deleteUser(user.externalId);
      } catch (e) {
        log.atWarn().withCause(e).log(`Failed to delete rejected signup firebase user ${user.externalId}`);
      }
    }
  }
  const reason = isDisposableEmailSignupBlocked(user) ? "disposable-email" : "personal-email";
  log.atInfo().log(`Rejected ${reason} signup: ${user.email} (${user.loginProvider})`);
  return true;
}
