import { withAuthRateLimit } from "../../../lib/server/rate-limit/auth";
import { Api, inferUrl, nextJsApiHandler } from "../../../lib/api";
import { ApiError } from "../../../lib/shared/errors";
import { getFirebaseUser, linkFirebaseUser } from "../../../lib/server/firebase-server";
import { getOrCreateUser } from "../../../lib/nextauth.config";
import { shouldRejectSignupEmail } from "../../../lib/server/signup-restrictions";
import { CreateUserResult } from "../../../lib/schema";
import { WORK_EMAIL_REQUIRED_MESSAGE } from "../../../lib/shared/email-domains";

export const api: Api = {
  url: inferUrl(__filename),
  POST: {
    auth: false,
    types: { result: CreateUserResult },
    handle: async ({ req }): Promise<CreateUserResult> => {
      const user = await getFirebaseUser(req);
      if (!user) {
        throw new ApiError("Not authorized", { status: 401 });
      }
      if (user.internalId) {
        throw new Error(
          `Firebase user already has internalId (${user.internalId}), this endpoint should not be called`
        );
      }
      // JITSU-70: require a work email. The policy (Firebase-only, GitHub exempt),
      // the existing-user guard (never reject a returning account), and the
      // orphan-account cleanup all live in the shared helper; here we just report
      // the refusal as a typed result rather than throwing.
      if (await shouldRejectSignupEmail(user)) {
        return { ok: false, rejected: "personal-email", message: WORK_EMAIL_REQUIRED_MESSAGE };
      }
      const dbUser = await getOrCreateUser({
        externalId: user.externalId,
        // TODO: fill with user.loginProvider and update all existing users
        loginProvider: "firebase",
        email: user.email,
        name: user.name || user.email,
        req,
        signupEmailChecked: true,
      });
      await linkFirebaseUser(user.externalId, dbUser.id);
      return { ok: true };
    },
  },
};

export default withAuthRateLimit(nextJsApiHandler(api), { bucket: "login" });
