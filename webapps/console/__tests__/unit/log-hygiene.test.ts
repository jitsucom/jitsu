import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { findSecretsInLogCalls } from "../support/log-hygiene";

// JITSU-302: no log call may be handed a credential. The checker is tested on snippets first, then run over the code.

const names = (code: string, extra: string[] = []) => findSecretsInLogCalls(code, "x.ts", extra).map(f => f.name);

describe("the checker finds a credential in the arguments of a log call", () => {
  it.each([
    ['log.atInfo().log("x", tokens)', "tokens"],
    ['log.atWarn().withCause(e).log("x", { token })', "token"],
    ['log.atError().log("x", JSON.stringify(req.cookies))', "cookies"],
    ["log.atDebug().log(`key ${secretKey}`)", "secretKey"],
    ["console.error(`bad ${hash}`, password)", "password"],
    ['getLog("a").atInfo().log("x", { a: tokens.id_token })', "id_token"],
    ['log.atInfo().log("x", { sasl: opts.sasl })', "sasl"],
    ['log.atDebug().log("x", JSON.stringify(userInfo))', "userInfo"],
    ['logger.atInfo().log("x", ...[csrfToken])', "csrfToken"],
    ['log.atInfo().log("x", ok ? token : "none")', "token"],
    ["log.atInfo().log(`Query: ${query}${processedParams}`)", "processedParams"],
    // the cause of a chained withCause is printed with its stack, so its arguments are looked at like the arguments of log
    ['log.atError().withCause(new Error(token)).log("request failed")', "token"],
    ['log.atError().withCause(new Error(`bad ${password}`)).log("request failed")', "password"],
    ['log.atWarn().withCause(wrap(refreshToken)).log("x")', "refreshToken"],
    // a literal index is a property name: req.headers["authorization"] is the Authorization header
    ['console.error(req.headers["authorization"])', "authorization"],
    ["console.error(req.headers['authorization'])", "authorization"],
    // a literal key on a cookie jar: the key is the name of the cookie, which can be anything, and the jar is what is read
    ['console.error(req.cookies?.["oidc-session"])', "cookies"],
    ['log.atInfo().log("x", req.cookies["session"])', "cookies"],
    ["console.error(cookie['anything'])", "cookie"],
    ['log.atInfo().log("x", user["password"])', "password"],
    ["log.atInfo().log(`got ${body[`token`]}`)", "token"],
    ['log.atInfo().log("x", cookies[name])', "cookies"],
    // an index made of digits is a position, written as a string: the object is what is read
    ['console.debug(processedParams["0"])', "processedParams"],
    ["console.debug(processedParams['12'])", "processedParams"],
    ["console.debug(processedParams[0])", "processedParams"],
    // a cookie jar written with a literal key (`req["cookies"]`), or behind a `!` or parentheses
    ['console.error(req["cookies"]?.["oidc-session"])', "cookies"],
    ['console.error(req["cookies"]["oidc-session"])', "cookies"],
    ['console.error(req.cookies!["oidc-session"])', "cookies"],
    ['console.error((req.cookies)["oidc-session"])', "cookies"],
    // the same jar behind a type assertion
    ['console.error((req.cookies as any)["oidc-session"])', "cookies"],
    ['console.error((<any>req.cookies)["oidc-session"])', "cookies"],
    ['console.error((req.cookies satisfies Jar)["oidc-session"])', "cookies"],
    ['console.error((req["cookies"] as Jar)!["oidc-session"])', "cookies"],
    // a computed property name is printed by the logger as the name of the property
    ["console.error({ [token]: 1 })", "token"],
    ["console.error({ [req.headers.authorization]: 1 })", "authorization"],
    ["console.error({ [`k_${token}`]: 1 })", "token"],
    ["console.error({ a: { [apiKey]: 1 } })", "apiKey"],
    // a credential read by its name given as a string
    ['console.error(req.headers.get("authorization"))', "authorization"],
    ['console.error(req.header("authorization"))', "authorization"],
    ['console.error(getHeader(req, "authorization"))', "authorization"],
    ['console.error(headers["get"]("authorization"))', "authorization"],
    // a log call written another way is still a log call: brackets, a type assertion, `.call`, a comma, `globalThis`
    ['console["error"](req.headers.authorization)', "authorization"],
    ["console['log'](token)", "token"],
    ['log.atError()["log"](token)', "token"],
    ['log["atError"]().log(token)', "token"],
    ['log.atError()["withCause"](e)["log"]("x", token)', "token"],
    ['log.atError()["withCause"](new Error(token))["log"]("x")', "token"],
    ["(console as any).error(token)", "token"],
    ["(console).error(token)", "token"],
    ["console.error.call(console, token)", "token"],
    ["console.error.apply(console, [token])", "token"],
    ["(0, console.error)(token)", "token"],
    ["globalThis.console.error(token)", "token"],
    ["log.atError().withCause(e).log.call(null, token)", "token"],
    // a method reference in parentheses, behind a type assertion or in a comma form: the receiver is still what is read
    ["console.error((req.headers.authorization.substring)(7))", "authorization"],
    ["console.error((token.slice)(0, 4))", "token"],
    ["console.error((token.slice as any)(0, 4))", "token"],
    ["console.error((0, token.slice)(0, 4))", "token"],
    ["console.error((token?.slice)(0, 4))", "token"],
    ["console.error(token.slice.bind(token)(0, 4))", "token"],
    // an index written as a literal behind a type assertion or parentheses is still that property
    ['console.error(req.headers["authorization" as const])', "authorization"],
    ['console.error(req.headers[("authorization")])', "authorization"],
    ['console.error(req.headers[<const>"authorization"])', "authorization"],
    ['console.error(req.headers["authorization" satisfies string])', "authorization"],
    ['console.error(req.cookies["oidc-session" as const])', "cookies"],
    ['console.error(req.headers.get("authorization" as const))', "authorization"],
    ['console.error(getHeader(req, "authorization" as const))', "authorization"],
    ['console.error(req["cookies" as const]["oidc-session"])', "cookies"],
    ['console.error(req[("cookies")]?.["oidc-session"])', "cookies"],
    ['console.error(token["slice" as const](0, 4))', "token"],
    // a built-in written with a bracket or through globalThis is the same built-in
    ['console.error(Object["keys"]({ [token]: 1 }))', "token"],
    ['console.error(Object.keys(Object["assign"]({}, { [token]: true })))', "token"],
    ["console.error(globalThis.Object.keys({ [token]: 1 }))", "token"],
    ['console.error(Object["keys"](Object["assign"]({}, { ...{ [token]: 1 } })))', "token"],
    // the keys of an object are the value when the key is computed from it
    ["console.error(Object.keys({ [token]: true }))", "token"],
    ["console.error(Object.keys({ [`k_${token}`]: 1 }))", "token"],
    ["console.error(Object.keys({ [token]: 1, ...x }))", "token"],
    ["console.error(Object.keys(({ [token]: 1 } as any)))", "token"],
    ["console.error(Object.keys(Object.assign({}, { [token]: 1 })))", "token"],
    ["console.error(Object.keys({ ...{ [token]: 1 } }))", "token"],
    ["console.error((Object.keys)({ [token]: 1 }))", "token"],
    ["console.error(Object.keys(x).map(k => token))", "token"],
    ['console.error((getHeader)(req, "authorization"))', "authorization"],
    ['console.error((getHeader as any)(req, "authorization"))', "authorization"],
    // juava's own level selector, and the builder given to the callback of `inDebug`
    ['log.at("error").log("request", headers.authorization)', "authorization"],
    ['log.at(level).log("request", token)', "token"],
    ['log.at("info").withCause(new Error(token)).log("x")', "token"],
    ['log.inDebug(l => l.log("request", headers.authorization))', "authorization"],
    ['log.inDebug(function (l) { l.log("x", token); })', "token"],
    ['log.inDebug(l => { l.withCause(e).log("x", token); })', "token"],
    ['log.inDebug(l => l.withCause(new Error(token)).log("x"))', "token"],
    ['log["inDebug"](l => l.log("x", token))', "token"],
    ['log.inDebug(l => l["log"]("x", token))', "token"],
    ['other.inDebug(l => l.log("x", token))', "token"],
    ['log.inDebug((builder) => builder.log("x", token))', "token"],
    ['log.inDebug(((l) => l.log("x", token)) as any)', "token"],
    ['log.inDebug(l => { if (ok) { l.log("x", token); } })', "token"],
    ['log.inDebug(l => { log.inDebug(m => m.log("x", token)); })', "token"],
    ['log.inDebug(l => l.log("a"), console.error(token))', "token"],
    ['log.inDebug((console.error(token), l => l.log("ok")))', "token"],
    // a callback picked by a condition: every branch is a callback
    ['log.inDebug(sd ? l => l.log("x", token) : l => l.log("no"))', "token"],
    ['log.inDebug(sd ? l => l.log("no") : l => l.log("x", token))', "token"],
    ['log.inDebug(sd && (l => l.log("x", token)))', "token"],
    ['log.inDebug(cb || (l => l.log("x", token)))', "token"],
    // a builder name is a builder only inside its own callback: each branch's own builder is checked
    ['log.inDebug(v ? l => l.log("x", token) : m => m.log("b"))', "token"],
    ['log.inDebug(v ? l => l.log("b") : m => m.log("x", token))', "token"],
    // a name that is picked by a condition: every possible name is looked at
    ['console.error(req.headers[c ? "authorization" : "user-agent"])', "authorization"],
    ['console.error(req.headers[c ? "user-agent" : "authorization"])', "authorization"],
    ['console.error(req.headers[a || "authorization"])', "authorization"],
    ['console.error(req.headers[(a ?? "authorization") as string])', "authorization"],
    ['console.error(req.headers.get(c ? "authorization" : "x"))', "authorization"],
    ['console.error(req.headers.get(a ?? "authorization"))', "authorization"],
    ['console.error(getHeader(req, c ? "authorization" : "x"))', "authorization"],
    ['console.error(req[c ? "cookies" : "cookie"]["oidc-session"])', "cookies"],
    ['console.error(req.cookies[c ? "a" : "b"])', "cookies"],
    ['console.error(token[c ? "slice" : "trim"](0))', "token"],
    ['console.error(req.headers[c ? "user-agent" : token])', "token"],
    ['console.error(req[c ? "other" : "cookies"]["oidc-session"])', "cookies"],
    ['console.error(token[c ? "includes" : "slice"](0))', "token"],
    // a method that is only partly known is not exempt: the other branch may return the value
    ['console.error(token[check ? "startsWith" : method]("prefix"))', "token"],
    ['console.error(token[a || "includes"]("x"))', "token"],
    ['console.error(token[c ? "startsWith" : (method as string)]("x"))', "token"],
    ['console.error(token[c ? "startsWith" : "concat"]("x"))', "token"],
    ['console.error(processedParams[c ? "0" : name])', "processedParams"],
    // only the message of console.assert is printed, but the rest is
    ["console.assert(false, token)", "token"],
    ['console.assert(ok, "m", token)', "token"],
    ['console.assert(console.error(token), "m")', "token"],
    ['console.assert.apply(console, [token, "m"])', "token"],
    // a spread among the arguments that are skipped may hold the message: nothing is skipped then
    ["console.assert(...[false, token] as const)", "token"],
    ["console.assert(...tokens)", "tokens"],
    ["console.assert.call(console, ...[false, token])", "token"],
    ["console.assert.call(...[console, false, token])", "token"],
    ["console.assert(false, ...[token])", "token"],
    ['console.assert(false, "m", ...[token])', "token"],
    ['log.inDebug(cb ?? (l => l.log("x", token)))', "token"],
    ['log.inDebug((l => l.log("x", token)) ?? cb)', "token"],
    ['log.inDebug((l => l.log("x", token)) || cb)', "token"],
    ['log.inDebug(a ? (b ? l => l.log("x", token) : cb) : cb2)', "token"],
    ['log.inDebug((sd ? l => l.log("x", token) : cb) as any)', "token"],
    ['log.inDebug(sd ? function (l) { l.log("x", token); } : cb)', "token"],
    ['log.inDebug(sd ? l => l.log("a") : m => m.log("x", token))', "token"],
    // the keys of an object picked by a condition
    ["console.error(Object.keys({ ...(c ? { [token]: true } : {}) }))", "token"],
    ["console.error(Object.keys(c ? { [token]: 1 } : {}))", "token"],
    ["console.error(Object.keys(c ? {} : { [token]: 1 }))", "token"],
    ["console.error(Object.keys(a || { [token]: 1 }))", "token"],
    ["console.error(Object.keys(a ?? { [token]: 1 }))", "token"],
    ["console.error(Object.keys(c && { [token]: 1 }))", "token"],
    ["console.error(Object.keys({ [token]: 1 } || a))", "token"],
    ["console.error(Object.keys({ [token]: 1 } ?? a))", "token"],
    ["console.error(Object.keys({ ...(c && { [token]: 1 }) }))", "token"],
    ["console.error(Object.keys(Object.assign({}, c ? { [token]: 1 } : {})))", "token"],
    ["console.error(Object.keys(((c ? { [token]: 1 } : {}) as any)))", "token"],
    ['log.inDebug((0, (console.error(token), l => l.log("ok"))))', "token"],
    // a fact-only method still hands a value over when it is only part of what is logged, or its argument is a log call
    ["console.debug(allowed.has(a) ? token : 1)", "token"],
    ["console.debug(tokens.has(token) && token)", "token"],
    ["console.debug(tokens.has(console.error(token)))", "token"],
    ["console.debug(cookies.get(token))", "cookies"],
    ['(console.error(token), log).inDebug(l => l.log("a"))', "token"],
    ['log.inDebug(l => l.log("a"), l => 1); log.at("info").log(token)', "token"],
    // the other methods of console and the trace level print their arguments too
    ['log.atError().withCause(new Error(token)).withCause(e).log("x")', "token"],
    ['log.atError().withCause(e).withCause(new Error(token)).log("x")', "token"],
    ["console.table(token)", "token"],
    ["console.dir(token)", "token"],
    ["console.trace(token)", "token"],
    ["console.assert(false, token)", "token"],
    ["console.group(token)", "token"],
    ["console.time(token)", "token"],
    ["log.atTrace().log(token)", "token"],
    // a function that returns a list or a copy hands the value over
    ["console.error(Object.entries(cookies))", "cookies"],
    ["console.error(Object.values(tokens))", "tokens"],
    ["console.error(Object.assign({}, req.cookies))", "cookies"],
    // an operator that returns an operand, not a boolean, still hands the value over
    ['console.error(token ?? "x")', "token"],
    ['console.error(token || "x")', "token"],
    ['console.error(token + "x")', "token"],
    ['console.error(token && "x")', "token"],
    ["console.error(token as string)", "token"],
    // a method call is made from what it is called on: the receiver is looked at, not only the name of the method
    ['log.atDebug().log("query", processedParams.join(","))', "processedParams"],
    ['console.error(req.headers.authorization.substring("bearer ".length))', "authorization"],
    ["console.error(token.slice(0, 8))", "token"],
    // look like the position-only methods but return the matched text, a character or an element
    ["console.error(authorization.match(/bearer (.*)/))", "authorization"],
    ["console.error(token.charCodeAt(0))", "token"],
    ["console.error(tokens.at(0))", "tokens"],
    ["console.error(tokens.find(t => t.live))", "tokens"],
    ['console.error(token.localeCompare("x"))', "token"],
    ['log.atInfo().log("x", token.toString())', "token"],
    ['log.atInfo().log("x", password?.trim())', "password"],
    ['log.atInfo().log("x", token["slice"](0, 4))', "token"],
    ['log.atInfo().log("x", authorization.trim().toLowerCase())', "authorization"],
    ['log.atInfo().log("x", getHeaders().authorization.split(" ")[1])', "authorization"],
    ['log.atInfo().log("x", { value: cookies.get("session") })', "cookies"],
    ['log.atError().withCause(new Error(token.slice(0, 4))).log("x")', "token"],
    ["log.atInfo().log(`got ${apiKey.substring(0, 4)}`)", "apiKey"],
    // the name of the method is looked at like any other name: a method called password() returns one
    ['log.atInfo().log("x", vault.password())', "password"],
  ])("%s", (code, name) => {
    expect(names(code)).toContain(name);
  });
});

// The policy, written out: these names are credentials wherever they appear in a log call. Removing one from the checker must
// fail here, so the list cannot shrink unnoticed.
const MUST_BE_FLAGGED = [
  "token",
  "tokens",
  "accessToken",
  "refreshToken",
  "idToken",
  "newToken",
  "secret",
  "secretKey",
  "password",
  "passwd",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "sasl",
  "authorization",
  "processedParams",
  "userInfo",
  "apiKey",
  "privateKey",
  "csrfCookie",
  "csrfToken",
  "currentUser",
];

describe("the names the checker must always flag", () => {
  it.each(MUST_BE_FLAGGED)("%s", name => {
    expect(names(`log.atInfo().log("x", ${name})`)).toContain(name);
  });

  it.each(["access_token", "refresh_token", "id_token", "ACCESS_TOKEN", "api-key", "API_KEY", "private_key"])(
    "%s, in snake or upper case, is the same name",
    name => {
      expect(names(`log.atInfo().log("x", { a: x.${name.replace(/-/g, "_")} })`)).toHaveLength(1);
    }
  );
});

describe("the checker leaves alone what cannot carry a secret", () => {
  it.each([
    'log.atInfo().log("the token is missing")',
    "log.atInfo().log(`Exchanging code for tokens`)",
    'log.atInfo().log("x", { idToken: !!tokens.id_token })',
    'log.atInfo().log("x", { expiresIn: tokens.expires_in })',
    'log.atInfo().log("x", { claims: Object.keys(userInfo).join(",") })',
    'log.atInfo().log("x", { has: Boolean(password), kind: typeof token, n: cookies.length })',
    'log.atInfo().log("x", { mechanism: opts.sasl?.mechanism })',
    'log.atInfo().log(`cookie ${csrfCookie ? "present" : "missing"}`)',
    'log.atInfo().log("x", token ? "set" : "unset")',
    "notALogger.push(token)",
    "something.log(token)",
    "console.log(`${a} ${b}`)",
    // a cause that is a plain error variable, a message about a token, and indexes that are not credential names
    'log.atError().withCause(err).log("request failed")',
    'log.atError().withCause(new Error("token expired")).log("x")',
    'log.atError().withCause(new Error(`failed for ${workspaceId}`)).log("x")',
    'console.error(req.headers["x-request-id"])',
    'log.atInfo().log("x", { n: tokens["expires_in"] })',
    'log.atInfo().log("x", { n: stats["cookies_total"] })',
    'log.atInfo().log("x", { n: req.headers["user-agent"] })',
    'log.atInfo().log("x", !!user["password"])',
    // a method that only answers a yes/no or a position does not hand the value over
    'log.atInfo().log("x", { present: cookies.has("session") })',
    'log.atInfo().log("x", { bearer: authorization.startsWith("Bearer ") })',
    'log.atInfo().log("x", { found: token.includes("x"), at: token.indexOf("x") })',
    'log.atInfo().log("x", { any: tokens.some(t => t.expired), all: tokens.every(t => t.ok) })',
    'log.atInfo().log("x", { at: processedParams.findIndex(p => p === null) })',
    'log.atInfo().log("x", { at: tokens.findLastIndex(t => t.expired) })',
    'log.atInfo().log("x", { at: req.headers.authorization.search(/^bearer /i) })',
    // a comparison answers true or false, whatever it compares
    'log.atInfo().log("x", { missing: req.headers.authorization === undefined })',
    'log.atInfo().log("x", { missing: authorization == null })',
    'log.atInfo().log("x", { present: authorization !== undefined, other: token != null })',
    'log.atInfo().log("x", { same: token === other, longer: password > "a", n: (tokens) instanceof Array })',
    'log.atInfo().log("x", { a: password < "a", b: password <= "a", c: password >= "a" })',
    'log.atInfo().log("x", { has: "session" in cookies })',
    // a function that returns only a boolean says nothing about the value it was given
    'log.atInfo().log("x", Object.hasOwn(req.headers, "authorization"))',
    'log.atInfo().log("x", Object.hasOwn(req.cookies, "oidc-session"))',
    'log.atInfo().log("x", Object.prototype.hasOwnProperty.call(req.headers, "authorization"))',
    'log.atInfo().log("x", hasOwnProperty.call(cookies, "a"))',
    'log.atInfo().log("x", { a: Reflect.has(tokens, "a"), b: Array.isArray(tokens), c: Number.isInteger(token) })',
    // the keys of an object say which names it has, not what they hold (unless a key is computed from a credential)
    'log.atInfo().log("x", Object.keys(userInfo))',
    'log.atInfo().log("x", Object.keys({ a: token }))',
    'log.atInfo().log("x", Object.keys({ ...tokens }))',
    'log.atInfo().log("x", Object.keys({ a: { [token]: 1 } }))',
    'log.atInfo().log("x", Object.keys({ [name]: 1 }))',
    'log.atInfo().log("x", Object.keys({ [token]: 1 }).length)',
    // a method reference that is not a credential, written in parentheses, and a fact method in parentheses
    'log.atInfo().log("x", (names.join)(","))',
    'log.atInfo().log("x", (cookies.has)("a"))',
    'log.atInfo().log("x", (Object.keys)(userInfo))',
    'log.atInfo().log("x", (Object.hasOwn)(req.cookies, "oidc-session"))',
    // the same built-ins written with brackets or through globalThis keep their exemption
    'log.atInfo().log("x", Object["keys"](userInfo))',
    'log.atInfo().log("x", Object["hasOwn"](req.cookies, "a"))',
    'log.atInfo().log("x", Object["prototype"]["hasOwnProperty"]["call"](cookies, "a"))',
    'log.atInfo().log("x", Array["isArray"](tokens))',
    'log.atInfo().log("x", Reflect["has"](tokens, "a"))',
    'log.atInfo().log("x", globalThis.Object.keys(userInfo))',
    'log.atInfo().log("x", window.Object.keys(userInfo))',
    'log.atInfo().log("x", global.Object.hasOwn(cookies, "a"))',
    'log.atInfo().log("x", self.Array.isArray(tokens))',
    'log.atInfo().log("x", (Boolean)(token))',
    // an index that is not a credential name, behind a type assertion or parentheses
    'log.atInfo().log("x", req.headers["user-agent" as const])',
    'log.atInfo().log("x", req.headers[("user-agent")])',
    // a condition around names only, and a callback that is not given to `inDebug`
    'log.atInfo().log("x", Object.keys(c ? userInfo : {}))',
    'log.atInfo().log("x", Object.keys(c ? { a: token } : {}))',
    'log.atInfo().log("x", Object.keys(a || userInfo))',
    'log.atInfo().log("x", Object.keys({ ...(c ? { a: token } : {}) }))',
    'log.inDebug(sd ? l => l.log("x", id) : l => l.log("x", id))',
    'foo(sd ? l => l.log("x", token) : cb)',
    'log.inDebug(sd ? l => l.log("x", id) : cb); log.inDebug(cb || (m => m.log("x", id)))',
    // a method that answers a boolean or a position says nothing about its arguments either
    'log.atInfo().log("x", allowedTokens.has(token))',
    'log.atInfo().log("x", tokens.includes(token))',
    'log.atInfo().log("x", header.startsWith(token))',
    'log.atInfo().log("x", header.endsWith(token))',
    'log.atInfo().log("x", list.indexOf(token), list.lastIndexOf(token))',
    'log.atInfo().log("x", re.test(token))',
    'log.atInfo().log("x", obj.hasOwnProperty(token))',
    'log.atInfo().log("x", allowed.search(token))',
    'log.atInfo().log("x", allowed.findIndex(t => t.token === a), allowed.findLastIndex(t => t.token))',
    'log.atInfo().log("x", tokens.some(t => t.token), tokens.every(t => t.token))',
    'log.atInfo().log("x", JSON.stringify({ ok: allowed.has(token) }))',
    "log.atInfo().log(`ok ${allowed.has(token)}`)",
    // a builder from `inDebug` that logs only ids, and a callback that is not given to `inDebug`
    "log.inDebug(l => l.log(`Processing ${message.type} for ${connection.id}`))",
    'log.inDebug(l => l.withCause(err).log("x", id))',
    'foo(l => l.log("x", token))',
    'log.inDebug(l => 1); l.log("x", token)',
    'log.inDebug(l => l.log("x")); log.inDebug(m => l.log("x", token))',
    'log.at("info").log("x", id)',
    // the first argument of console.assert is a condition, not printed
    'console.assert(token, "missing access token")',
    'console["assert"](token, "m")',
    'console.assert.call(console, token, "m")',
    'console.assert(!token, "m")',
    'console.assert(tokens.has(a), "m")',
    'console.assert(authorization, "no header", req.url)',
    // a builder name from one callback is not a builder outside it, nor in the other callback
    'log.inDebug(verbose ? math => math.log("debug") : (math.log(token), l => l.log("ok")))',
    'log.inDebug(v ? l => l.log("a") : (l.log(token), m => m.log("b")))',
    'log.inDebug(v ? l => m.log("x", token) : m => l.log("b"))',
    // methods picked by a condition that both only answer a boolean or a position
    'log.atInfo().log("x", tokens[c ? "includes" : "startsWith"](token))',
    // names picked by a condition that are not credentials
    'log.atInfo().log("x", req.headers[c ? "user-agent" : "x-id"])',
    'log.atInfo().log("x", req.headers.get(c ? "user-agent" : "x-id"))',
    'log.atInfo().log("x", getHeader(req, c ? "a" : "b"))',
    // not a log call, however it is written
    'notALogger["push"](token)',
    'something["log"](token)',
    "(foo as any).error(token)",
    "console.error.toString(token)",
    // `void` returns undefined, and a lookup by a name that is not a credential reads nothing secret
    'log.atInfo().log("x", void token)',
    'log.atInfo().log("x", req.headers.get("user-agent"))',
    'log.atInfo().log("x", getHeader(req, "x-request-id"))',
    // a name given as a string to a method that only answers a yes/no is not a read
    'log.atInfo().log("x", { has: req.headers.has("authorization") })',
    'log.atInfo().log("x", { key: { [name]: 1 }, other: { [`k_${id}`]: 1 } })',
    // an index that is not a credential name, written as digits
    'log.atInfo().log("x", params["0"])',
    // a receiver that is not a credential, and a safe wrapper as the receiver
    'log.atInfo().log("x", names.join(","))',
    'log.atInfo().log("x", ms.elapsedMs())',
    'log.atInfo().log("x", users.map(u => u.id))',
    'log.atInfo().log("x", { n: processedParams.length })',
    'log.atInfo().log("x", Object.keys(userInfo).join(","))',
  ])("%s", code => {
    expect(names(code)).toEqual([]);
  });

  it("denies the extra names given for one file", () => {
    expect(names('log.atInfo().log("x", user)')).toEqual([]);
    expect(names('log.atInfo().log("x", user)', ["user"])).toEqual(["user"]);
  });

  it("reports the line of the call", () => {
    const found = findSecretsInLogCalls('const a = 1;\n\nlog.atInfo().log("x", tokens);', "x.ts");
    expect(found).toMatchObject([{ line: 3, name: "tokens" }]);
  });
});

// The code. Where a log call legitimately names one of these, it goes here with the reason: the list starts empty on purpose.
const ALLOWED: Record<string, string> = {};

const root = path.resolve(__dirname, "../../../..");
const SCAN = [
  "webapps/console/lib",
  "webapps/console/pages",
  "webapps/console/components",
  "services/rotor/src",
  "libs/juava/src",
  "libs/core-functions-lib/src",
  "libs/destination-functions/src",
];
// a browser file that logs a Firebase user object holds tokens under any name
const EXTRA_DENIED: Record<string, string[]> = { "webapps/console/lib/firebase-client.tsx": ["user"] };

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = path.join(dir, entry);
    if (entry === "node_modules" || entry === "dist" || entry === ".next") return [];
    if (statSync(full).isDirectory()) return files(full);
    return /\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.|\.d\.ts$/.test(entry) ? [full] : [];
  });
}

// paths are compared as written in this file, with `/`, on every platform (on Windows `path` gives `\\`)
const posix = (p: string) => p.split(path.sep).join("/");

describe("the code", () => {
  const all = SCAN.flatMap(d => files(path.join(root, d))).map(posix);

  it("scans the code it is meant to scan", () => {
    expect(all.length).toBeGreaterThan(300);
    expect(all.some(f => f.endsWith("pages/api/auth/dynamic-oidc/callback.ts"))).toBe(true);
    expect(all.some(f => f.endsWith("services/rotor/src/lib/db.ts"))).toBe(true);
  });

  it("hands no credential to a log call", () => {
    const problems: string[] = [];
    for (const file of all) {
      const rel = posix(path.relative(root, file));
      if (ALLOWED[rel]) continue;
      for (const f of findSecretsInLogCalls(readFileSync(file, "utf8"), file, EXTRA_DENIED[rel] ?? [])) {
        problems.push(`${rel}:${f.line} passes "${f.name}" to a log call: ${f.call}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
