import { checkHash, checkRawToken, getLog } from "juava";

const log = getLog("rotor-auth");

export type HttpAuthEnv = { ROTOR_AUTH_TOKENS?: string; ROTOR_RAW_AUTH_TOKENS?: string };

type Authorizer = (token: string) => boolean;

let cached: { key: string; authorizer: Authorizer | "open" } | undefined;

/**
 * An authorizer for a comma separated list. An empty or blank entry (a trailing comma) is a typo, not a token that a request
 * without an Authorization header could match, so it is dropped. An entry is compared as it is written AND trimmed: the
 * console sends the same configured value after "Bearer " without trimming it, so a value with a space at its start or end has
 * to keep working, and a list written "a, b" accepts "b" as well.
 */
function authorizerOf(list: string, check: (hashOrPlain: string, secret: string) => boolean): Authorizer {
  // each form once: an entry with no space around it is the same string as its trimmed form, and is checked once
  const entries = [
    ...new Set(
      list
        .split(",")
        .filter(entry => entry.trim().length > 0)
        .flatMap(entry => [entry, entry.trim()])
    ),
  ];
  return token => entries.some(entry => check(entry, token));
}

function authorizerFor(env: HttpAuthEnv): Authorizer | "open" {
  const key = JSON.stringify([env.ROTOR_AUTH_TOKENS ?? null, env.ROTOR_RAW_AUTH_TOKENS ?? null]);
  if (cached?.key === key) {
    return cached.authorizer;
  }
  let authorizer: Authorizer | "open";
  if (env.ROTOR_AUTH_TOKENS || env.ROTOR_RAW_AUTH_TOKENS) {
    const hashed = !!env.ROTOR_AUTH_TOKENS;
    const list = (hashed ? env.ROTOR_AUTH_TOKENS : env.ROTOR_RAW_AUTH_TOKENS) as string;
    // A list with no token in it authorizes nobody.
    authorizer = authorizerOf(list, hashed ? checkHash : checkRawToken);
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
