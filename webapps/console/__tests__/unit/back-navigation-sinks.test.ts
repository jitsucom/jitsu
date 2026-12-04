import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// A `backTo` query value is chosen by whoever sends the link, so a navigation built from it has to go through resolveBackTo
// (lib/auth-redirect.ts). This reads the source of the pages and components and fails for a navigation that builds its target
// from a `backTo` itself. It is a text scan: it sees a line that mentions backTo and navigates (router.push, router.replace,
// window.location), and it does not follow the value through a variable that is renamed first.
const root = path.resolve(__dirname, "../..");
const dirs = ["pages", "components"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

const navigates = /router\.(push|replace)\(|window\.location|location\.(assign|replace)\(|\.href\s*=/;

describe("navigations built from a backTo query value", () => {
  const lines = dirs
    .flatMap(dir => sources(path.join(root, dir)))
    .flatMap(file =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((text, index) => ({ file: path.relative(root, file), line: index + 1, text }))
    )
    .filter(({ text }) => /backTo/i.test(text) && navigates.test(text));

  // The five navigations of the editors and the destinations page. If this count drops, the scan below no longer looks at them.
  it("sees the navigations it is meant to guard", () => {
    const uses = dirs
      .flatMap(dir => sources(path.join(root, dir)))
      .flatMap(file => readFileSync(file, "utf8").split("\n"))
      .filter(text => text.includes("resolveBackTo("));
    expect(uses.length).toBeGreaterThanOrEqual(5);
  });

  it("builds every one of them with resolveBackTo", () => {
    const raw = lines.filter(({ text }) => !text.includes("resolveBackTo"));
    expect(raw.map(({ file, line }) => `${file}:${line}`)).toEqual([]);
  });
});
