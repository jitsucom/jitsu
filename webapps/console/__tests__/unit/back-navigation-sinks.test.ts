import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// A `backTo` query value is chosen by whoever sends the link, so the place a navigation goes to has to come from resolveBackTo
// (lib/auth-redirect.ts). This reads the source of the pages and components, finds every navigation (router.push,
// router.replace, location.assign, location.replace, and an assignment to location or location.href), takes the destination it
// is given (the argument, or the variable it names, followed to the definition just before it in the same file, so each
// handler gets its own) and asks of that destination: does it come from resolveBackTo, and if not, does it still read a backTo?
// A destination that reads a backTo without resolveBackTo is a failure. It is a text scan: it follows a variable defined in the
// same file with const or let, not a value that is passed through a function, a property or another file.
const root = path.resolve(__dirname, "../..");
const dirs = ["pages", "components"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

/** The text from `start` up to the `)` that closes the call, or up to the `;` or the closing bracket that ends an assignment. */
function until(text: string, start: number, stop: (c: string, depth: number) => boolean): string {
  let depth = 0;
  let i = start;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      // a string literal: its brackets and semicolons are text, not structure (a template's ${...} is not followed into)
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (stop(c, depth)) break;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
  }
  return text.slice(start, i).trim();
}

/**
 * The text with its comments replaced by spaces (line breaks kept, so offsets and line numbers stay the same). A quote or a
 * bracket in a comment is not code, and a `//` inside a string ("https://...") is not a comment.
 */
function withoutComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      for (; j < text.length && text[j] !== c; j++) if (text[j] === "\\") j++;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      for (; i < text.length && text[i] !== "\n"; i++) out += " ";
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop - 1;
    } else {
      out += c;
    }
  }
  return out;
}

/** Each navigation of a file: the text of its destination, where it is in the file and the line it starts on. */
function navigations(text: string): { destination: string; index: number; line: number }[] {
  const found: { destination: string; index: number; line: number }[] = [];
  const add = (index: number, destination: string) =>
    found.push({ destination, index, line: text.slice(0, index).split("\n").length });
  // router.push(x), router.replace(x), location.assign(x), location.replace(x)
  for (const match of text.matchAll(/(?:router\.(?:push|replace)|location\.(?:assign|replace))\(/g)) {
    add(
      match.index!,
      until(text, match.index! + match[0].length, (c, depth) => c === ")" && depth === 0)
    );
  }
  // location = x, window.location = x, location.href = x (not a comparison)
  for (const match of text.matchAll(
    /(?<!\b(?:const|let|var)\s+)(?<![\w$.])(?:(?:window|document|self|top|parent|globalThis)\.)*location(?:\.href)?\s*=(?![=>])/g
  )) {
    add(
      match.index!,
      until(
        text,
        match.index! + match[0].length,
        (c, depth) => (c === ";" && depth === 0) || (depth === 0 && /[)\]}]/.test(c))
      )
    );
  }
  return found;
}

/**
 * `const name = <expression>;` and `let name = <expression>;` of a file, with where each one is. The expression is read ahead,
 * not consumed, so a definition inside the expression of another (a handler that is itself a const) is found too.
 */
function definitions(text: string): { name: string; expression: string; index: number }[] {
  return [...text.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?=([^;]+);)/g)].map(m => ({
    name: m[1],
    expression: m[2],
    index: m.index!,
  }));
}

const fromResolveBackTo = (expression: string) => expression.includes("resolveBackTo(");
// A backTo that is read, not the "backTo=" key of a query string, and not a value that is encoded into a query string.
const readsBackTo = (expression: string) =>
  /(?<![&?\w])backTo\b(?!=)/.test(expression.replace(/encodeURIComponent\((?:[^()]|\([^()]*\))*\)/g, ""));

/** Every navigation of a source text, with whether its destination comes from resolveBackTo and whether it reads a backTo. */
export function scan(source: string) {
  const text = withoutComments(source);
  const defs = definitions(text);
  return navigations(text).map(({ destination, index, line }) => {
    // the definition of the variable that is closest before the navigation: the one of the handler the navigation is in
    const own = /^[A-Za-z_$][\w$]*$/.test(destination)
      ? defs.filter(d => d.name === destination && d.index < index).pop()
      : undefined;
    const expression = own ? own.expression : destination;
    return { line, validated: fromResolveBackTo(expression), reads: readsBackTo(expression) };
  });
}

const files = dirs
  .flatMap(dir => sources(path.join(root, dir)))
  .map(file => ({ name: path.relative(root, file), text: readFileSync(file, "utf8") }))
  .filter(file => file.text.includes("backTo"));

const checked = files.flatMap(file =>
  scan(file.text).map(n => ({ ...n, file: file.name, where: `${file.name}:${n.line}` }))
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
    expect(flagged("onSuccess={() => (window.location.href = backTo)}")).toBe(1);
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
