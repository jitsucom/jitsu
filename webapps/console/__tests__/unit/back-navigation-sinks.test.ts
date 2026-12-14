import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// A `backTo` query value is chosen by whoever sends the link, so the place a navigation goes to has to come from resolveBackTo
// (lib/auth-redirect.ts). This reads the source of the pages and components, finds every navigation (router.push,
// router.replace, location.assign, location.replace, and an assignment to location or location.href), takes the destination it
// is given (the argument, or the variable it names, followed to the definition visible at that point, so each handler gets
// its own) and asks of that destination: does it come from resolveBackTo, and if not, does it still read a backTo?
// A destination that reads a backTo without resolveBackTo is a failure. The files are parsed with the TypeScript parser, so
// comments, strings, templates and regular expression literals are read as the language reads them. A variable is followed to
// its definition in the same file, not a value that is passed through a function, a property or another file.
const root = path.resolve(__dirname, "../..");
const dirs = ["pages", "components"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

const GLOBALS = new Set(["window", "document", "self", "top", "parent", "globalThis"]);

/** True for `location`, `window.location`, `window.document.location` and the like: the browser's location, not a property of some other object. */
function isBrowserLocation(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return node.text === "location";
  if (ts.isPropertyAccessExpression(node) && node.name.text === "location") return isGlobalChain(node.expression);
  return false;
}
function isGlobalChain(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return GLOBALS.has(node.text);
  return ts.isPropertyAccessExpression(node) && GLOBALS.has(node.name.text) && isGlobalChain(node.expression);
}
/** `location`, `location.href` and their `window.` / `document.` forms: something that can be assigned to in order to navigate. */
function isNavigationTarget(node: ts.Node): boolean {
  if (isBrowserLocation(node)) return true;
  return ts.isPropertyAccessExpression(node) && node.name.text === "href" && isBrowserLocation(node.expression);
}

/**
 * The destination expressions of a navigation node, none when the node is not a navigation. The Pages Router's push and replace
 * take two URLs (the route to render and the URL to display), and each is a destination of its own.
 */
function destinationsOf(node: ts.Node): ts.Expression[] {
  // router.push(x), router.replace(x), location.assign(x), location.replace(x)
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { expression: target, name } = node.expression;
    const router =
      ts.isIdentifier(target) && target.text === "router" && (name.text === "push" || name.text === "replace");
    const browser = isBrowserLocation(target) && (name.text === "assign" || name.text === "replace");
    if (router) return node.arguments.slice(0, 2);
    if (browser) return node.arguments.slice(0, 1);
  }
  // location = x, window.location = x, location.href = x (an assignment, not a comparison or a declaration)
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    isNavigationTarget(node.left)
  ) {
    return [node.right];
  }
  return [];
}

/** The scope a declaration lives in: the closest block, function body or file around it. */
function scopeOf(node: ts.Node): ts.Node {
  let scope: ts.Node = node.parent;
  while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isCaseBlock(scope)) scope = scope.parent;
  return scope;
}

/** The initializer of the variable `name` that is visible at `at`: declared before it, in a scope that holds it, closest first. */
function definitionOf(source: ts.SourceFile, name: string, at: ts.Node): ts.Expression | undefined {
  let found: ts.VariableDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      node.getStart() < at.getStart()
    ) {
      const scope = scopeOf(node.parent.parent ?? node);
      if (
        scope.getStart() <= at.getStart() &&
        at.getEnd() <= scope.getEnd() &&
        (!found || node.getStart() > found.getStart())
      ) {
        found = node;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found?.initializer;
}

const fromResolveBackTo = (expression: ts.Node): boolean => {
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "resolveBackTo")
      found = true;
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return found;
};

// A backTo that is read: an identifier, a property or a string key named backTo. A value that is encoded into a query string
// (encodeURIComponent(backTo)) is not a navigation to it, and a "backTo=" in a string is only text.
const readsBackTo = (expression: ts.Node): boolean => {
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "encodeURIComponent")
      return;
    if (ts.isIdentifier(node) && node.text === "backTo") found = true;
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "backTo"
    )
      found = true;
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return found;
};

/**
 * Every navigation of a source text, with whether its destination comes from resolveBackTo and whether it reads a backTo. The
 * text is parsed with the TypeScript parser, so comments, strings, templates and regular expression literals are what the
 * language says they are and not what a pattern guesses.
 */
export function scan(text: string, fileName = "scanned.tsx") {
  // .ts and .tsx differ: <string>x is a type assertion in one and an element in the other
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: { line: number; validated: boolean; reads: boolean }[] = [];
  const visit = (node: ts.Node) => {
    for (const destination of destinationsOf(node)) {
      // a variable is followed to its definition visible at the navigation: the one of the handler the navigation is in
      const expression = (ts.isIdentifier(destination) && definitionOf(source, destination.text, node)) || destination;
      found.push({
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        validated: fromResolveBackTo(expression),
        reads: readsBackTo(expression),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const files = dirs
  .flatMap(dir => sources(path.join(root, dir)))
  .map(file => ({ name: path.relative(root, file), text: readFileSync(file, "utf8") }))
  .filter(file => file.text.includes("backTo"));

const checked = files.flatMap(file =>
  scan(file.text, file.name).map(n => ({ ...n, file: file.name, where: `${file.name}:${n.line}` }))
);

describe("navigations that use a backTo query value", () => {
  it("takes every destination of a navigation from resolveBackTo, or does not read a backTo at all", () => {
    const unchecked = checked.filter(n => !n.validated && n.reads);
    expect(unchecked.map(n => n.where)).toEqual([]);
  });

  // The five navigations of the editors and the destinations page, by file. If a count drops, a destination no longer comes
  // from resolveBackTo, or the scan no longer sees it.
  it("sees the five destinations it is meant to guard, in the files they are in", () => {
    const perFile: Record<string, number> = {};
    for (const n of checked.filter(n => n.validated)) perFile[n.file] = (perFile[n.file] ?? 0) + 1;
    expect(perFile).toEqual({
      "components/ConfigObjectEditor/ConfigEditor.tsx": 2,
      "components/ConnectionEditorPage/ConnectionEditorPage.tsx": 2,
      "pages/[workspaceId]/destinations.tsx": 1,
    });
  });
});

// The scan itself, on small sources: it has to fail where a guard should fail.
describe("the scan", () => {
  const flagged = (text: string) => scan(text).filter(n => !n.validated && n.reads).length;

  it("flags a navigation that goes straight to a backTo", () => {
    expect(flagged("router.push(router.query.backTo)")).toBe(1);
    expect(flagged("router.replace(`/${slug}${backTo}`)")).toBe(1);
  });

  it("flags a browser location navigation that goes to a backTo", () => {
    expect(flagged("window.location.href = router.query.backTo;")).toBe(1);
    expect(flagged("window.location = backTo;")).toBe(1);
    expect(flagged("location.href = `${backTo}`;")).toBe(1);
    expect(flagged("window.location.assign(backTo)")).toBe(1);
    expect(flagged("window.location.replace(backTo)")).toBe(1);
    expect(flagged("const go = () => (window.location.href = backTo);")).toBe(1);
  });

  it("does not flag a comparison, a location read, or a navigation that does not use a backTo", () => {
    expect(flagged("if (location.href == backTo) {}")).toBe(0);
    expect(flagged("const here = window.location.href; router.push('/home')")).toBe(0);
  });

  it("is not stopped by a bracket inside a string literal", () => {
    expect(flagged('router.push(type.endsWith("]") ? "/destinations" : backTo)')).toBe(1);
    expect(flagged("router.push(type.endsWith(')') ? '/destinations' : backTo)")).toBe(1);
    expect(flagged("router.push(x ? `)` : backTo)")).toBe(1);
    expect(flagged('window.location.href = ok ? "a;b" : backTo;')).toBe(1);
  });

  it("does not take a local variable named location for a navigation", () => {
    expect(flagged("const location = router.query.backTo;")).toBe(0);
    expect(flagged("let location = backTo;")).toBe(0);
    expect(scan("const location = backTo;")).toEqual([]);
  });

  it("flags an assignment through document.location, as well as window.location", () => {
    expect(flagged("document.location.href = backTo;")).toBe(1);
    expect(flagged("document.location = backTo;")).toBe(1);
    expect(flagged("window.document.location.href = backTo;")).toBe(1);
    expect(flagged("self.location.href = backTo;")).toBe(1);
    expect(flagged("this.location = backTo;")).toBe(0); // a property of some other object, not the browser's location
  });

  it("is not thrown off by a quote or a bracket inside a comment", () => {
    const comment = `router.replace("/destinations" /* don't retain the editor in history */);\nconst backTo = router.query.backTo;`;
    expect(flagged(comment)).toBe(0);
    expect(scan(comment)).toHaveLength(1);
    expect(flagged("router.push(x ? '/a' // it's a bracket ) here\n : backTo)")).toBe(1);
    expect(flagged("router.push(/* ) */ backTo)")).toBe(1);
  });

  it("is not thrown off by a regular expression literal", () => {
    expect(flagged('router.push(/^\\//.test(backTo) ? backTo : "/destinations")')).toBe(1);
    expect(flagged("router.push(/'/.test(x) ? backTo : '/destinations')")).toBe(1);
    expect(flagged("router.push(/[)]/.test(x) ? backTo : '/destinations')")).toBe(1);
  });

  it("checks the displayed URL (the second argument) of push and replace on its own", () => {
    expect(flagged("router.push('/settings', backTo)")).toBe(1);
    expect(flagged("router.replace('/settings', router.query.backTo)")).toBe(1);
    expect(flagged("router.push(backTo, '/settings')")).toBe(1);
    // validation of one argument does not cover the other
    expect(flagged("router.push(resolveBackTo(slug, backTo) ?? '/x', backTo)")).toBe(1);
    expect(flagged("router.push('/settings', undefined, { shallow: true })")).toBe(0);
  });

  it("parses a .ts file as TypeScript and a .tsx file as TSX", () => {
    const assertion = "const view = <string>selectedView;\nrouter.push(backTo);";
    expect(scan(assertion, "page.ts").filter(n => !n.validated && n.reads)).toHaveLength(1);
    expect(scan("const el = <div>{x}</div>;\nrouter.push(backTo);", "page.tsx").filter(n => n.reads)).toHaveLength(1);
  });

  it("passes a destination that comes from resolveBackTo, directly or through a variable", () => {
    expect(flagged("router.push(resolveBackTo(slug, router.query.backTo) ?? '/x')")).toBe(0);
    expect(flagged("const target = resolveBackTo(slug, router.query.backTo); router.push(target);")).toBe(0);
    expect(scan("window.location.href = resolveBackTo(slug, backTo) ?? '/x';")[0].validated).toBe(true);
  });

  it("gives each handler its own variable: an unvalidated one in the first is not hidden by a validated one in the second", () => {
    const text = [
      "const cancel = () => { const target = router.query.backTo; router.push(target); };",
      "const save = () => { const target = resolveBackTo(slug, router.query.backTo); router.push(target); };",
    ].join("\n");
    expect(flagged(text)).toBe(1);
    expect(scan(text).map(n => n.validated)).toEqual([false, true]);
  });
});
