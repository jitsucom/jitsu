import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// A `backTo` query value is chosen by whoever sends the link, so the place a navigation goes to has to come from resolveBackTo
// (lib/auth-redirect.ts). This reads the source of the pages and components, finds every router.push and router.replace call,
// takes the destination it is given (the argument, or the variable it names, followed to its definition in the same file) and
// asks of that destination: does it come from resolveBackTo, and if not, does it still read a backTo? A destination that reads a
// backTo without resolveBackTo is a failure. It is a text scan: it follows a variable defined in the same file with const or
// let, not a value that is passed through a function, a property or another file.
const root = path.resolve(__dirname, "../..");
const dirs = ["pages", "components"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

/** The text between the parentheses of each `router.push(` and `router.replace(` call, with the line it starts on. */
function navigations(text: string): { destination: string; line: number }[] {
  const found: { destination: string; line: number }[] = [];
  for (const match of text.matchAll(/router\.(?:push|replace)\(/g)) {
    let depth = 1;
    let i = match.index! + match[0].length;
    const start = i;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    found.push({ destination: text.slice(start, i - 1).trim(), line: text.slice(0, match.index).split("\n").length });
  }
  return found;
}

/** `const name = <expression>;` and `let name = <expression>;` of a file: the expression of each name (the last one wins). */
function definitions(text: string): Map<string, string> {
  const defs = new Map<string, string>();
  for (const match of text.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/g)) {
    defs.set(match[1], match[2]);
  }
  return defs;
}

const fromResolveBackTo = (expression: string) => expression.includes("resolveBackTo(");
// A backTo that is read, not the "backTo=" key of a query string, and not a value that is encoded into a query string.
const readsBackTo = (expression: string) =>
  /(?<![&?\w])backTo\b(?!=)/.test(expression.replace(/encodeURIComponent\((?:[^()]|\([^()]*\))*\)/g, ""));

const files = dirs
  .flatMap(dir => sources(path.join(root, dir)))
  .map(file => ({ name: path.relative(root, file), text: readFileSync(file, "utf8") }))
  .filter(file => file.text.includes("backTo"));

const checked = files.flatMap(file => {
  const defs = definitions(file.text);
  return navigations(file.text).map(({ destination, line }) => {
    const expression = /^[A-Za-z_$][\w$]*$/.test(destination) ? defs.get(destination) ?? destination : destination;
    return {
      where: `${file.name}:${line}`,
      file: file.name,
      validated: fromResolveBackTo(expression),
      reads: readsBackTo(expression),
    };
  });
});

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
