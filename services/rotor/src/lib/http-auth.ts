import { Authorizer, checkHash, checkRawToken, createAuthorized, getLog } from "juava";

const log = getLog("rotor-auth");

export type HttpAuthEnv = { ROTOR_AUTH_TOKENS?: string; ROTOR_RAW_AUTH_TOKENS?: string };

let cached: { key: string; authorizer: Authorizer | "open" } | undefined;

function authorizerFor(env: HttpAuthEnv): Authorizer | "open" {
  const key = JSON.stringify([env.ROTOR_AUTH_TOKENS ?? null, env.ROTOR_RAW_AUTH_TOKENS ?? null]);
  if (cached?.key === key) {
    return cached.authorizer;
  }
  let authorizer: Authorizer | "open";
  if (env.ROTOR_AUTH_TOKENS || env.ROTOR_RAW_AUTH_TOKENS) {
    const hashed = !!env.ROTOR_AUTH_TOKENS;
    const list = (hashed ? env.ROTOR_AUTH_TOKENS : env.ROTOR_RAW_AUTH_TOKENS) as string;
    // createAuthorized drops empty and blank entries: a trailing comma in the variable is a typo, not a token that a request
    // without an Authorization header could match. A list with no token in it authorizes nobody.
    authorizer = createAuthorized(list, hashed ? checkHash : checkRawToken);
    if (!list.split(",").some(entry => entry.trim().length > 0)) {
      log
        .atError()
        .log(
          `${hashed ? "ROTOR_AUTH_TOKENS" : "ROTOR_RAW_AUTH_TOKENS"} has no token in it: every request will be refused.`
        );
    }
  } else {
    log.atWarn().log("No auth tokens are configured. Rotor is open for everyone.");
    authorizer = "open";
  }
  cached = { key, authorizer };
  return authorizer;
}

/**
 * True when `token` (the bearer token of a request, "" when there is none) is one of the configured tokens. A request with no
 * token is never accepted when tokens are configured. When none is configured at all, rotor is open (and says so in the log).
 */
export function checkHttpAuth(token: string, env: HttpAuthEnv): boolean {
  const authorizer = authorizerFor(env);
  if (authorizer === "open") {
    return true;
  }
  return token.length > 0 && authorizer(token);
}
