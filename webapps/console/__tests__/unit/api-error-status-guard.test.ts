import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// JITSU-321: `new ApiError(message)` without a status answers 500, and in production the response of an unexpected 500
// is generic, so the message the caller needed (sign-up is disabled, the domain is taken, the workspace is not there)
// never reaches them, and the refusal counts as a server error. A refusal gets a 4xx status. A failure that is ours
// stays 500 and is listed here, with the reason, so adding one is a decision and not an accident.
const ROOT = join(__dirname, "../..");

const KEPT_AT_500: { file: string; message: string; why: string }[] = [
  {
    file: "pages/api/init-user.ts",
    message: "Inconsistent state, loginProvider or externalId is empty",
    why: "a broken session token: our bug, not the caller's input",
  },
  {
    file: "pages/api/init-user.ts",
    message: "There's another user with given external id",
    why: "two profiles for one external id: data inconsistency",
  },
  { file: "pages/api/oauth/service.ts", message: "Method was disabled as it is not used", why: "a retired endpoint" },
  {
    file: "lib/api.ts",
    message: "doesn't match required schema",
    why: "our handler returned something its own result schema rejects",
  },
  {
    file: "lib/nextauth.config.ts",
    message: "Username is not defined",
    why: "inside NextAuth's authorize callback, which does not go through the API wrapper",
  },
  { file: "lib/nextauth.config.ts", message: "User not found after update", why: "a write that vanished: ours" },
  { file: "lib/oidc.ts", message: "Malformed OIDC config", why: "the instance's own configuration" },
];

/** Skips a quoted string starting at `i` (a template literal may nest `${ ... }`). Returns the index after it. */
function skipString(src: string, i: number): number {
  const quote = src[i];
  i++;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    if (quote === "`" && c === "$" && src[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < src.length && depth) {
        const d = src[i];
        if (d === "`" || d === '"' || d === "'") {
          i = skipString(src, i);
          continue;
        }
        if (d === "{") depth++;
        else if (d === "}") depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return i;
}

/** The text of every `new ApiError(...)` call, with the contents of strings blanked so a message cannot look like code. */
function apiErrorCalls(src: string): { line: number; code: string; text: string }[] {
  const out: { line: number; code: string; text: string }[] = [];
  const re = /new ApiError\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length;
    let depth = 1;
    let code = "";
    while (i < src.length && depth) {
      const c = src[i];
      if (c === "`" || c === '"' || c === "'") {
        const end = skipString(src, i);
        code += '""';
        i = end;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      code += c;
      i++;
    }
    out.push({
      line: src.slice(0, m.index).split("\n").length,
      code,
      text: src.slice(m.index, i),
    });
  }
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (["node_modules", ".next", "__tests__", "build"].includes(name)) return [];
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

const found = ["lib", "pages"]
  .flatMap(dir => sourceFiles(join(ROOT, dir)))
  .flatMap(file => {
    const rel = relative(ROOT, file);
    return apiErrorCalls(readFileSync(file, "utf8"))
      .filter(call => !/\bstatus\b/.test(call.code))
      .map(call => ({ file: rel, line: call.line, text: call.text }));
  });

describe("ApiError without a status", () => {
  it("is only used for failures that are ours, each listed with its reason", () => {
    const unlisted = found.filter(
      f => !KEPT_AT_500.some(k => k.file === f.file && f.text.includes(k.message.slice(0, 30)))
    );
    expect(
      unlisted.map(f => `${f.file}:${f.line}  ${f.text.replace(/\s+/g, " ").slice(0, 110)}`),
      "A new ApiError without a status answers 500, which a production response turns into a generic error. Give a " +
        "refusal its 4xx status; if the failure really is ours, add it to KEPT_AT_500 with the reason."
    ).toEqual([]);
  });

  it("has no stale entries in the list of failures kept at 500", () => {
    const stale = KEPT_AT_500.filter(
      k => !found.some(f => f.file === k.file && f.text.includes(k.message.slice(0, 30)))
    );
    expect(stale.map(k => `${k.file}: ${k.message}`)).toEqual([]);
  });

  it("finds the calls it is meant to find (the scan itself works)", () => {
    expect(found.length).toBe(KEPT_AT_500.length);
    const sample = apiErrorCalls('throw new ApiError(`a (${x}`, { status: 403 }); new ApiError("b");');
    expect(sample.map(s => /\bstatus\b/.test(s.code))).toEqual([true, false]);
  });
});

describe("ApiError response objects", () => {
  it("do not hand back what the caller submitted", () => {
    // A validation error says which fields failed (`zodError`, `error.issues`). Returning the submitted object or body as
    // well can return a saved secret (an update validates the stored config merged with the patch) or a password that
    // is then written to the log, which prints the response object.
    const echoing = ["lib", "pages"]
      .flatMap(dir => sourceFiles(join(ROOT, dir)))
      .flatMap(file =>
        apiErrorCalls(readFileSync(file, "utf8"))
          .filter(call => call.code.includes("responseObject"))
          .filter(call => /\b(object|body|config|payload|input)\s*:/.test(call.code.split("responseObject")[1]))
          .map(call => `${relative(ROOT, file)}:${call.line}`)
      );
    expect(echoing).toEqual([]);
  });
});
