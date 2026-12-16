import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// JITSU-296. A password is hashed and checked with lib/server/password.ts (argon2id). The token hash of juava (createHash and checkHash,
// one salted SHA-512 pass) is for random tokens that are checked on every request, and must not come back to a password path. This reads
// the source of the console and finds every file that reads or writes the UserPassword table, then asks that none of them takes the token hash.
const root = path.resolve(__dirname, "../..");
const dirs = ["lib", "pages", "components", "scripts"];

function sources(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "__tests__" ? [] : sources(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

/** True when the text reads or writes the stored password of a user. */
export const touchesStoredPassword = (text: string) =>
  /\buserPassword\b|\.password\??\.hash\b|include:\s*\{\s*password\b|changeAtNextLogin/.test(text);

/** True when the text imports the token hash helpers from juava. */
export const importsTokenHash = (text: string) =>
  [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']juava["']/g)].some(m =>
    m[1].split(",").some(name => ["createHash", "checkHash"].includes(name.trim().split(/\s+as\s+/)[0]))
  );

const files = dirs
  .flatMap(dir => sources(path.join(root, dir)))
  .map(file => ({ name: path.relative(root, file), text: readFileSync(file, "utf8") }));
const passwordFiles = files.filter(f => touchesStoredPassword(f.text));

describe("password paths", () => {
  it("finds the files that read or write the stored password", () => {
    expect(passwordFiles.map(f => f.name).sort()).toEqual([
      "lib/nextauth.config.ts",
      "lib/server/password.ts",
      "lib/server/seed.ts",
      "pages/api/user/change-password.ts",
    ]);
  });

  // lib/server/password.ts reads the old format with checkHash: that is the one place, and it never makes an old hash (no createHash)
  it("none of them takes the token hash of juava, except password.ts to read the old format", () => {
    expect(
      passwordFiles.filter(f => f.name !== "lib/server/password.ts" && importsTokenHash(f.text)).map(f => f.name)
    ).toEqual([]);
    const passwordModule = files.find(f => f.name === "lib/server/password.ts")!;
    expect(passwordModule.text).toMatch(/import\s*\{\s*checkHash\s*\}\s*from\s*["']juava["']/);
    expect(passwordModule.text).not.toMatch(/\bcreateHash\b\s*\(/);
  });

  it("the token paths still use it (API keys, CLI keys, MCP tokens)", () => {
    const users = files.filter(f => importsTokenHash(f.text)).map(f => f.name);
    expect(users).toEqual(
      expect.arrayContaining(["lib/api.ts", "pages/api/user/keys.ts", "lib/server/mcp-server/auth.ts"])
    );
  });

  it("the check itself sees an import of the token hash, and ignores other juava imports", () => {
    expect(importsTokenHash('import { assertTrue, checkHash, createHash } from "juava";')).toBe(true);
    expect(importsTokenHash('import { createHash as tokenHash } from "juava";')).toBe(true);
    expect(importsTokenHash('import { getLog, randomId } from "juava";')).toBe(false);
    expect(touchesStoredPassword("db.prisma().userPassword.update({})")).toBe(true);
    expect(touchesStoredPassword("const x = credentials.password;")).toBe(false);
  });
});
