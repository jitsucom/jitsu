import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import ts from "typescript";
import { loggableUrl } from "../../lib/server/loggable-url";

describe("loggableUrl", () => {
  it.each([
    ["/api/workspace?__unsafe_token=key:secret", "/api/workspace"],
    ["/api/a/b?x=1&__unsafe_token=key:secret#frag", "/api/a/b"],
    ["/api/a#frag", "/api/a"],
    ["/api/plain", "/api/plain"],
    ["/api/trailing?", "/api/trailing"],
    ["", ""],
  ])("%s -> %s", (input, expected) => {
    expect(loggableUrl(input)).toBe(expected);
  });

  it("returns an empty string for a missing url", () => {
    expect(loggableUrl(undefined)).toBe("");
  });
});

// The helper only helps if it is used: a request URL put into a log line or an error message as is carries the query string, and
// with it `__unsafe_token`. The guard reads the console's own source (lib and pages/api) with the TypeScript parser and looks at
// every access to the url of a request, so it does not depend on how a line is written: a template literal, a concatenation, an
// alias (`const u = req.url`), a destructuring or `req["url"]` are all found. Each one has to be the argument of loggableUrl(), or
// one of the listed uses that is not logging. Limits: it only sees an access to `req.url` or `request.url`, so a request held
// under another name is not seen, and it reads source, not what a log line finally contains.
describe("request URLs in logs and errors", () => {
  const root = join(__dirname, "../..");
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap(entry => {
      const full = join(dir, entry);
      if (entry === "node_modules" || entry === ".next") return [];
      if (statSync(full).isDirectory()) return sourceFiles(full);
      return /\.(ts|tsx)$/.test(entry) && !/\.d\.ts$/.test(entry) ? [full] : [];
    });
  const files = [...sourceFiles(join(root, "lib")), ...sourceFiles(join(root, "pages", "api"))];

  const isSentError = (p: ts.Node): boolean => {
    if (!ts.isBinaryExpression(p) || p.operatorToken.kind !== ts.SyntaxKind.PlusToken) return false;
    let top: ts.Node = p;
    while (ts.isBinaryExpression(top.parent) && top.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
      top = top.parent;
    const prop = top.parent;
    if (!ts.isPropertyAssignment(prop) || prop.name.getText() !== "error" || !ts.isObjectLiteralExpression(prop.parent))
      return false;
    const call = prop.parent.parent;
    return (
      ts.isCallExpression(call) &&
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === "send"
    );
  };

  type UseKind = "echo" | "scheme-check" | "url-parse";
  type Use = { line: number; allowedAs?: UseKind; text: string };
  // What a property key is called, however it is written: `url`, `"url"`, `'url'`, `["url"]` and `[`url`]` are all `url`. A key that is
  // computed from something else has no name here.
  const keyName = (name: ts.Node): string | undefined => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
    if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
    return undefined;
  };
  // the request itself, or the request in parentheses, a cast (`req as any`, `<any>req`) or a non-null assertion (`req!`)
  const unwrap = (n: ts.Node): ts.Node => {
    while (
      ts.isParenthesizedExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isTypeAssertionExpression(n)
    ) {
      n = n.expression;
    }
    return n;
  };
  const isRequestName = (n: ts.Node) => {
    const u = unwrap(n);
    return ts.isIdentifier(u) && (u.text === "req" || u.text === "request");
  };
  // the url read is the string given to `new URL(...)` to take its path and query apart, directly or as the left side of a default
  // (`new URL(req.url || "/", base)`): the parser does not log. It only sees the argument, not where the parsed value goes, so a
  // file that uses it has to be listed below.
  const isUrlParseArgument = (n: ts.Node): boolean => {
    let arg: ts.Node = n;
    while (
      ts.isBinaryExpression(arg.parent) &&
      arg.parent.left === arg &&
      (arg.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        arg.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      arg = arg.parent;
    }
    const call = arg.parent;
    return (
      ts.isNewExpression(call) &&
      ts.isIdentifier(call.expression) &&
      call.expression.text === "URL" &&
      call.arguments?.[0] === arg
    );
  };
  // every place a file reads the url of a request, with whether it is inside loggableUrl() or one of the three known non-logging shapes
  function urlUses(file: string): Use[] {
    const source = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const uses: Use[] = [];
    const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const visit = (n: ts.Node) => {
      const viaProperty = ts.isPropertyAccessExpression(n) && n.name.text === "url" && isRequestName(n.expression);
      const viaBracket =
        ts.isElementAccessExpression(n) &&
        isRequestName(n.expression) &&
        ts.isStringLiteralLike(n.argumentExpression) &&
        n.argumentExpression.text === "url";
      const viaDestructuring =
        ts.isVariableDeclaration(n) &&
        !!n.initializer &&
        isRequestName(n.initializer) &&
        ts.isObjectBindingPattern(n.name) &&
        n.name.elements.some(e => keyName(e.propertyName ?? e.name) === "url");
      if (viaProperty || viaBracket || viaDestructuring) {
        const p = n.parent;
        const inHelper =
          ts.isCallExpression(p) &&
          ts.isIdentifier(p.expression) &&
          p.expression.text === "loggableUrl" &&
          p.arguments[0] === n;
        if (!inHelper) {
          // the one echo that is allowed is the answer of the 404 route: `….send({ error: "…" + req.url })`, a concatenation that is the
          // `error` property of the object given to `send`. A concatenation anywhere else in that file is checked like any other.
          const echo = isSentError(p);
          const check = ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === "startsWith";
          const parse = isUrlParseArgument(n);
          uses.push({
            line: lineOf(n),
            allowedAs: echo ? "echo" : check ? "scheme-check" : parse ? "url-parse" : undefined,
            text: n.getText(sf).slice(0, 60),
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return uses;
  }

  // The uses that are not a log line: the 404 answer repeats the path to the caller who sent it, and the OIDC login state reads the
  // scheme of the url and takes its path and query apart to build the redirect to the canonical host (JITSU-302). Anything else
  // that reads the url of a request is a failure until it goes through loggableUrl().
  const NOT_LOGGING: Record<string, UseKind[]> = {
    [join("pages", "api", "[...not-found-404].ts")]: ["echo"],
    [join("lib", "server", "oidc-login-state.ts")]: ["scheme-check", "url-parse"],
  };

  it("scans the code it is meant to scan", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some(f => f.endsWith(join("lib", "api.ts")))).toBe(true);
    expect(files.some(f => f.endsWith(join("lib", "server", "firebase-server.ts")))).toBe(true);
    // the guard sees the helper's own uses: api.ts has them, so a parser that found nothing would not pass for a clean file
    const apiSource = readFileSync(join(root, "lib", "api.ts"), "utf8");
    expect(apiSource).toContain("loggableUrl(req.url)");
  });

  it("no request url reaches a log line or an error message without loggableUrl()", () => {
    const offenders = files.flatMap(file => {
      const rel = relative(root, file);
      return urlUses(file)
        .filter(u => !(u.allowedAs && NOT_LOGGING[rel]?.includes(u.allowedAs)))
        .map(u => `${rel}:${u.line}: ${u.text}`);
    });
    expect(offenders).toEqual([]);
  });

  it("the list of uses that are not logging is current: each listed file still has such a use", () => {
    for (const [rel, kinds] of Object.entries(NOT_LOGGING)) {
      for (const kind of kinds) {
        expect(urlUses(join(root, rel)).some(u => u.allowedAs === kind)).toBe(true);
      }
    }
  });

  it("the guard finds each way of reading a url (so it can fail)", () => {
    const dir = mkdtempSync(join(tmpdir(), "url-guard-"));
    try {
      const sample = (code: string) => {
        const f = join(dir, "sample.ts");
        writeFileSync(f, code);
        return urlUses(f).map(u => u.line);
      };
      expect(sample("log(`failed ${req.method} ${req.url}`);")).toEqual([1]);
      expect(sample('log("failed " + req.url);')).toEqual([1]); // not the 404 shape: the + is only allowed in the listed file
      expect(sample("const u = req.url;\nlog(u);")).toEqual([1]);
      expect(sample("const { url } = req;\nlog(url);")).toEqual([1]);
      expect(sample('log(req["url"]);')).toEqual([1]);
      // the request wrapped in a cast, a non-null assertion or parentheses is still the request
      expect(sample("log((req as any).url);")).toEqual([1]);
      expect(sample("log(req!.url);")).toEqual([1]);
      expect(sample("log((<any>req).url);")).toEqual([1]);
      expect(sample("log(((req)).url);")).toEqual([1]);
      expect(sample('log((req as any)["url"]);')).toEqual([1]);
      expect(sample("const { url } = req as any;\nlog(url);")).toEqual([1]);
      expect(sample("log((other as any).url);")).toEqual([]);
      // destructuring with the key written as a string, a computed string or a template: the key is what it means, not how it is spelled
      expect(sample('const { "url": path } = req;\nlog(path);')).toEqual([1]);
      expect(sample("const { 'url': path, method } = req;\nlog(path);")).toEqual([1]);
      expect(sample('const { ["url"]: path } = req;\nlog(path);')).toEqual([1]);
      expect(sample("const { [`url`]: path } = req;\nlog(path);")).toEqual([1]);
      expect(sample("const { method, url: path } = request;\nlog(path);")).toEqual([1]);
      expect(sample('const { "method": m, "urls": u } = req;\nlog(m, u);')).toEqual([]);
      expect(sample('const { ["method"]: m } = req;\nlog(m);')).toEqual([]);
      expect(sample("log(request.url);")).toEqual([1]);
      expect(sample("log(loggableUrl(req.url));")).toEqual([]);
      expect(sample("log(req.method);\nconst q = req.query;")).toEqual([]);
      // which uses are the allowed echo: only the `error` of the object given to send()
      const kinds = (code: string) => {
        const f = join(dir, "sample.ts");
        writeFileSync(f, code);
        return urlUses(f).map(u => u.allowedAs);
      };
      expect(kinds('res.status(404).send({ error: "API route not found: " + req.url });')).toEqual(["echo"]);
      expect(kinds('res.send({ error: "a " + "b " + req.url });')).toEqual(["echo"]);
      expect(kinds('log.atInfo().log("not found: " + req.url);')).toEqual([undefined]);
      expect(kinds('res.send({ message: "x " + req.url });')).toEqual([undefined]);
      expect(kinds('logger.info({ error: "x " + req.url });')).toEqual([undefined]);
      expect(kinds('const m = { error: "x " + req.url };')).toEqual([undefined]);
      expect(kinds('res.send({ error: "x" });\nlog("y " + req.url);')).toEqual([undefined]);
      // the url given to `new URL(...)` to be taken apart is the allowed parse; the same url as its base, or joined to something, is not
      expect(kinds('const u = new URL(req.url || "/", "http://placeholder.invalid");')).toEqual(["url-parse"]);
      expect(kinds('const u = new URL(req.url ?? "/", "http://placeholder.invalid");')).toEqual(["url-parse"]);
      expect(kinds('const u = new URL(req.url, "http://placeholder.invalid");')).toEqual(["url-parse"]);
      expect(kinds('const u = new URL("/", req.url);')).toEqual([undefined]);
      expect(kinds('const u = new URL("x" + req.url);')).toEqual([undefined]);
      expect(kinds('const u = new URL("/" || req.url);')).toEqual([undefined]);
      expect(kinds("const u = new Other(req.url);")).toEqual([undefined]);
      expect(kinds('log(req.url || "/");')).toEqual([undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
