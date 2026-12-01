import ts from "typescript";

/**
 * JITSU-302: finds log calls that are handed a credential. Logs are copied to places with a wider audience than the code that
 * wrote them, so a token, a key, a cookie jar or a whole user object must never be an argument of a log call.
 *
 * A log call is `console.<level>(...)`, or `<logger>.at<Level>()[.withCause(..)].log(...)`. In its arguments, string text is
 * ignored (a message may say "token"); every other value is looked at: an identifier, the last name of a property access, a
 * shorthand property, the parts of a template. Values that cannot carry the secret (`!!token`, `typeof token`, `x.length`,
 * `Object.keys(x)`, `Boolean(x)`) are skipped.
 *
 * The receiver of a method call is looked at too: `processedParams.join(",")` and `req.headers.authorization.substring(7)` hand
 * the parameters and the header to the log. Only a method that answers a yes/no or a position says nothing about the value it
 * is called on (see ANSWERS_A_FACT).
 */
export type Finding = { line: number; name: string; call: string };

// names compared in lower case with underscores and dashes removed: idToken, id_token and ID-TOKEN are the same name
const DENIED = new Set(
  [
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
  ].map(n => n.toLowerCase())
);
const norm = (name: string) => name.toLowerCase().replace(/[_-]/g, "");

// methods whose answer is only a boolean or a numeric position: `cookies.has("a")`, `authorization.startsWith("Bearer ")` or
// `authorization.search(/^bearer /i)` does not hand the value to the log, so what they are called on is not looked at. Every
// other method (`join`, `slice`, `substring`, `match`, `charCodeAt`, `at`, `toString`, `trim`, `split`, `filter`, ...) returns
// something made from its receiver, so the receiver is.
const ANSWERS_A_FACT = new Set([
  "has",
  "includes",
  "startsWith",
  "endsWith",
  "indexOf",
  "lastIndexOf",
  "findIndex",
  "findLastIndex",
  "search",
  "some",
  "every",
  "test",
  "hasOwnProperty",
]);

// operators whose result is a boolean: comparing a credential says nothing about its value (`&&`, `||` and `??` return an operand)
const ANSWERS_A_BOOLEAN = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);

// functions that return only a boolean or a count: logging `Object.hasOwn(req.cookies, "a")` says nothing
// about the value of the cookie
const ANSWERS_A_BOOLEAN_CALLEES = new Set([
  "Boolean",
  "Object.hasOwn",
  "Object.prototype.hasOwnProperty.call",
  "hasOwnProperty.call",
  "Reflect.has",
  "Array.isArray",
  "Number.isNaN",
  "Number.isFinite",
  "Number.isInteger",
]);

// `globalThis.Object.keys` is `Object.keys`
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "global", "self"]);

// an expression with the wrappers that do not change its value taken off: `x!`, `(x)`, `x as T`, `<T>x`, `x satisfies T`,
// and the comma form `(0, x)`
function unwrap(e: ts.Expression): ts.Expression {
  while (
    ts.isNonNullExpression(e) ||
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken)
  ) {
    e = ts.isBinaryExpression(e) ? e.right : e.expression;
  }
  return e;
}

// the text of a string written as a literal, also behind `as const`, `<const>` or parentheses: `"authorization" as const`
function literalText(e: ts.Expression): string | undefined {
  const x = unwrap(e);
  return ts.isStringLiteralLike(x) ? x.text : undefined;
}

// the expressions a value can come from: `c ? a : b` is `a` or `b`, `x || y` and `x ?? y` and `x && y` are `x` or `y`; also
// through parentheses, casts and the comma form
function valueBranches(raw: ts.Expression): ts.Expression[] {
  const e = unwrap(raw);
  if (ts.isConditionalExpression(e)) return [...valueBranches(e.whenTrue), ...valueBranches(e.whenFalse)];
  if (ts.isBinaryExpression(e) && PICKS_AN_OPERAND.has(e.operatorToken.kind)) {
    return [...valueBranches(e.left), ...valueBranches(e.right)];
  }
  return [e];
}
const PICKS_AN_OPERAND = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

// every string literal a value can be: `c ? "authorization" : "user-agent"` is both, `a || "authorization"` is one
function literalTexts(raw: ts.Expression): string[] {
  return valueBranches(raw)
    .filter(ts.isStringLiteralLike)
    .map(l => l.text);
}

// the name after the dot or in a literal bracket, and what it is read from: `console.error` and `console["error"]`
function member(e: ts.Expression): { name: string; object: ts.Expression } | undefined {
  const x = unwrap(e);
  if (ts.isPropertyAccessExpression(x)) return { name: x.name.text, object: x.expression };
  if (ts.isElementAccessExpression(x)) {
    const name = literalText(x.argumentExpression);
    if (name !== undefined) return { name, object: x.expression };
  }
  return undefined;
}

// the name of a chain as written with dots, whatever way each part is spelled: `Object.keys`, `Object["keys"]` and
// `globalThis.Object.keys` are all "Object.keys"; "" when a part is not a plain name
function dottedName(raw: ts.Expression): string {
  const e = unwrap(raw);
  if (ts.isIdentifier(e)) return e.text;
  const m = member(e);
  if (!m) return "";
  const object = dottedName(m.object);
  if (object === "") return "";
  return GLOBAL_OBJECTS.has(object) ? m.name : `${object}.${m.name}`;
}

// the last name of a chain, however it is written: `req.cookies`, `req["cookies"]`, `cookies`, `req.cookies!`,
// `(req.cookies as Jar)`
function lastName(raw: ts.Expression): string {
  return lastNames(raw)[0] ?? "";
}

// the same, when the bracket holds a condition: `req[c ? "cookies" : "cookie"]` is both
function lastNames(raw: ts.Expression): string[] {
  const e = unwrap(raw);
  if (ts.isPropertyAccessExpression(e)) return [e.name.text];
  if (ts.isIdentifier(e)) return [e.text];
  if (ts.isElementAccessExpression(e)) return literalTexts(e.argumentExpression);
  return [];
}

export function findSecretsInLogCalls(source: string, fileName = "file.ts", extraDenied: string[] = []): Finding[] {
  const denied = new Set([...DENIED, ...extraDenied.map(norm)]);
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const findings: Finding[] = [];

  // the methods of `console` that print their arguments
  const CONSOLE_METHODS = new Set([
    "log",
    "info",
    "warn",
    "error",
    "debug",
    "trace",
    "table",
    "dir",
    "dirxml",
    "assert",
    "group",
    "groupCollapsed",
    "count",
    "countReset",
    "time",
    "timeEnd",
    "timeLog",
  ]);
  // the names of the log builders given to the callbacks of `log.inDebug(l => ...)` that the scan is inside of
  const builders: string[] = [];
  // the callbacks given to `inDebug` and the name each calls its builder: the name is a builder only inside that callback
  const builderOf = new Map<ts.Node, string>();
  // `log.atError()`, `log.atInfo().withCause(e)`, also written with brackets or `?.`
  const levelCallInChain = (raw: ts.Expression): boolean => {
    const e = unwrap(raw);
    // the builder handed to an `inDebug(l => ...)` callback
    if (ts.isIdentifier(e)) return builders.includes(e.text);
    const m = ts.isCallExpression(e) ? member(e.expression) : undefined;
    if (!m) return false;
    // `log.atError()` and juava's own selector, `log.at("error")`
    if (m.name === "at" || /^at(Trace|Debug|Info|Warn|Error)$/.test(m.name)) return true;
    return m.name === "withCause" && levelCallInChain(m.object);
  };
  // a function that prints: `console.error`, `console["error"]`, `globalThis.console.warn`, `log.atError().log`
  const isLogFunction = (raw: ts.Expression): boolean => {
    const m = member(raw);
    if (!m) return false;
    if (CONSOLE_METHODS.has(m.name) && lastName(m.object) === "console") return true;
    return m.name === "log" && levelCallInChain(m.object);
  };
  // the function a call prints with, looking through `.call(...)` and `.apply(...)`; undefined when it is not a log call
  const logFunctionOf = (node: ts.CallExpression): ts.Expression | undefined => {
    if (isLogFunction(node.expression)) return unwrap(node.expression);
    const m = member(node.expression);
    if (m && (m.name === "call" || m.name === "apply") && isLogFunction(m.object)) return unwrap(m.object);
    return undefined;
  };

  // `Object.keys`, `(Object.keys)`, `Object["keys"]`, `globalThis.Object.keys`: all "Object.keys"
  const calleeText = (call: ts.CallExpression) => dottedName(call.expression);

  // what the keys of an object are made from: only an object literal with a computed key can hand a value to the list of keys
  // (`Object.keys({ [token]: 1 })` is `[token]`; `Object.keys(userInfo)` and `Object.keys({ a: token })` are names)
  const keyLeaks = (raw: ts.Expression, out: string[]) => {
    for (const e of valueBranches(raw)) {
      if (ts.isObjectLiteralExpression(e)) {
        for (const p of e.properties) {
          if (ts.isSpreadAssignment(p)) keyLeaks(p.expression, out);
          else if (p.name && ts.isComputedPropertyName(p.name)) inspect(p.name.expression, out);
        }
      } else if (ts.isCallExpression(e) && calleeText(e) === "Object.assign") {
        e.arguments.forEach(a => keyLeaks(a, out));
      }
    }
  };

  // a value that is only used to say whether or how much of something exists cannot leak it
  const isSafeWrapper = (n: ts.Node): boolean => {
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isTypeOfExpression(n) || ts.isVoidExpression(n)) return true;
    // `authorization === undefined`, `token == null`, `n > 3`: the result is a boolean, whatever the operands are
    if (ts.isBinaryExpression(n) && ANSWERS_A_BOOLEAN.has(n.operatorToken.kind)) return true;
    if (ts.isPropertyAccessExpression(n) && ["length", "size"].includes(n.name.text)) return true;
    if (ts.isCallExpression(n)) {
      return ANSWERS_A_BOOLEAN_CALLEES.has(calleeText(n));
    }
    return false;
  };

  const inspect = (n: ts.Node, out: string[]) => {
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || isSafeWrapper(n)) return;
    if (ts.isCallExpression(n) && calleeText(n) === "Object.keys") {
      n.arguments.forEach(a => keyLeaks(a, out));
      return;
    }
    if (ts.isIdentifier(n)) {
      out.push(n.text);
      return;
    }
    if (ts.isPropertyAccessExpression(n)) {
      // the value is the last name of the chain: `req.cookies` is a cookie jar, `tokens.expires_in` is a number
      out.push(n.name.text);
      return;
    }
    if (ts.isElementAccessExpression(n)) {
      // the index can be picked by a condition (`headers[c ? "authorization" : "user-agent"]`): look at each possible value
      const branches = valueBranches(n.argumentExpression);
      // `x["0"]` reads the same element as `x[0]`: an index made of digits is a position, not a property name
      const isName = (b: ts.Expression) => ts.isStringLiteralLike(b) && !/^\d+$/.test(b.text);
      const names = branches.filter(isName).map(b => (b as ts.StringLiteralLike).text);
      // a literal index is a property name, like the name after a dot: `req.headers["authorization"]` is the
      // Authorization header and `tokens["expires_in"]` is a number
      out.push(...names);
      if (names.length > 0) {
        // except on a cookie jar: there the key is just the name of one cookie, and what is read is the cookie
        // (`req.cookies?.["oidc-session"]` and `req["cookies"]["oidc-session"]` are a signed session token)
        for (const jar of lastNames(n.expression)) {
          if (norm(jar) === "cookies" || norm(jar) === "cookie") out.push(jar);
        }
      }
      // a computed or numeric index: the object may be the secret (`cookies[name]`, `processedParams[0]`), and so may the index
      const others = branches.filter(b => !isName(b));
      if (others.length > 0) {
        inspect(n.expression, out);
        others.forEach(b => inspect(b, out));
      }
      return;
    }
    if (ts.isShorthandPropertyAssignment(n)) {
      out.push(n.name.text);
      return;
    }
    if (ts.isPropertyAssignment(n)) {
      // `{ [token]: 1 }` is logged with the value of `token` as the name of the property
      if (ts.isComputedPropertyName(n.name)) inspect(n.name.expression, out);
      inspect(n.initializer, out);
      return;
    }
    if (ts.isConditionalExpression(n)) {
      // `token ? "present" : "missing"` only tests the value: what the expression returns is what gets logged
      inspect(n.whenTrue, out);
      inspect(n.whenFalse, out);
      return;
    }
    if (ts.isCallExpression(n)) {
      // `x.join(",")`, `x["join"](",")` and `(x.join)(",")`: the name of the method is looked at like any other name, the
      // arguments as before, and so is the receiver, because the value of the call is made from it
      // the method can be picked by a condition too: `token[c ? "slice" : "trim"](0)`
      const callee = unwrap(n.expression);
      const m = member(n.expression);
      const methods = m
        ? [m.name]
        : ts.isElementAccessExpression(callee)
        ? literalTexts(callee.argumentExpression)
        : [];
      if (methods.length > 0 && (m || ts.isElementAccessExpression(callee))) {
        const object = m ? m.object : (callee as ts.ElementAccessExpression).expression;
        out.push(...methods);
        // exempt only when every method it can be is known, and every one of them answers a boolean or a position
        const known =
          m !== undefined ||
          valueBranches((callee as ts.ElementAccessExpression).argumentExpression).every(b =>
            ts.isStringLiteralLike(b)
          );
        if (!known || !methods.every(name => ANSWERS_A_FACT.has(name))) {
          inspect(object, out);
          // a name given as a string is a lookup: `req.headers.get("authorization")` reads the header
          n.arguments.forEach(a => out.push(...literalTexts(a)));
          n.arguments.forEach(a => inspect(a, out));
        }
        // a method that only answers a boolean or a position gives nothing back of what it is called on or with:
        // `allowed.has(token)` logs a boolean
        return;
      }
      // `getHeader(req, "authorization")`
      if (ts.isIdentifier(unwrap(n.expression))) n.arguments.forEach(a => out.push(...literalTexts(a)));
    }
    ts.forEachChild(n, c => inspect(c, out));
  };

  // the arguments of every withCause(...) in the chain before the final .log(...): the logger prints the cause with its stack,
  // so `log.atError().withCause(new Error(token)).log("x")` logs the token
  const causeArguments = (raw: ts.Expression): ts.Expression[] => {
    const out: ts.Expression[] = [];
    let current = unwrap(raw);
    while (ts.isCallExpression(current)) {
      const m = member(current.expression);
      if (!m) break;
      if (m.name === "withCause") out.push(...current.arguments);
      current = unwrap(m.object);
    }
    return out;
  };

  const visit = (node: ts.Node) => {
    const ownBuilder = builderOf.get(node);
    if (ownBuilder !== undefined) {
      builders.push(ownBuilder);
      ts.forEachChild(node, visit);
      builders.pop();
      return;
    }
    const logFunction = ts.isCallExpression(node) ? logFunctionOf(node) : undefined;
    if (ts.isCallExpression(node) && logFunction) {
      const names: string[] = [];
      const m = member(logFunction);
      // `console.assert(condition, message...)` only tests the condition; with `.call` the first argument is `this`
      const way = unwrap(node.expression) === logFunction ? undefined : member(node.expression)?.name;
      const wanted =
        m?.name === "assert" && lastName(m.object) === "console" ? (way === "call" ? 2 : way === "apply" ? 0 : 1) : 0;
      // a spread among the skipped arguments hides how many values it holds: skip nothing then
      const skipped = node.arguments.slice(0, wanted).some(ts.isSpreadElement) ? 0 : wanted;
      node.arguments.slice(skipped).forEach(a => inspect(a, names));
      if (m) causeArguments(m.object).forEach(a => inspect(a, names));
      for (const name of names) {
        if (denied.has(norm(name))) {
          findings.push({
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            name,
            call: node.getText(sf).replace(/\s+/g, " ").slice(0, 140),
          });
        }
      }
    }
    // `log.inDebug(l => l.log("x", token))`: in the callback, its first parameter is a log builder
    if (ts.isCallExpression(node)) {
      const callback = member(node.expression)?.name === "inDebug" ? node.arguments[0] : undefined;
      // the callback can be picked by a condition: `log.inDebug(detailed ? l => l.log(x) : l => l.log(y))`; each one names its
      // own builder
      const fns = (callback ? valueBranches(callback) : []).filter(
        (f): f is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(f) || ts.isFunctionExpression(f)
      );
      let found = false;
      for (const f of fns) {
        const param = f.parameters[0]?.name;
        if (param && ts.isIdentifier(param)) {
          builderOf.set(f, param.text);
          found = true;
        }
      }
      if (callback && found) {
        visit(node.expression);
        visit(callback);
        node.arguments.slice(1).forEach(visit);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return findings;
}
