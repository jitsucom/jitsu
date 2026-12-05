import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// JITSU-296. `pnpm build:manage` bundles scripts/manage.ts with esbuild, and the Docker start script runs the result
// (`node build/manage.js seed`), which creates the seeded user and so hashes a password. The argon2 library is a native addon: esbuild has to
// be told what to do with its .node file, and the bundle has to find the binding when it runs, from wherever it is copied to.
const root = path.resolve(__dirname, "../..");
const esbuild = path.join(root, "node_modules/.bin/esbuild");
const script: string = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts["build:manage"];

/** The arguments of the package script's esbuild command, with the output moved to `outfile`. */
const flags = (outfile: string, entry?: string) =>
  script
    .replace(/^esbuild\s+/, "")
    .split(/\s+/)
    .map(a => (a.startsWith("--outfile=") ? `--outfile=${outfile}` : entry && !a.startsWith("--") ? entry : a));

describe("the management CLI bundle (pnpm build:manage)", () => {
  it("builds", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    expect(() => execFileSync(esbuild, flags(path.join(out, "manage.js")), { cwd: root, stdio: "pipe" })).not.toThrow();
  });

  // The image copies the bundle from the builder stage. The .node file has a hash in its name that changes, so it cannot be named in a COPY:
  // the folder is copied, or the pattern has to match it. A file that is built but not copied is a bundle that fails to load in the image.
  it("reaches the Docker image whole: every file the build writes next to manage.js is covered by a COPY of all.Dockerfile", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    execFileSync(esbuild, flags(path.join(out, "manage.js")), { cwd: root, stdio: "pipe" });
    const written = readdirSync(out);
    expect(written).toContain("manage.js");
    expect(written.some(f => f.endsWith(".node"))).toBe(true);

    const dockerfile = readFileSync(path.join(root, "../../all.Dockerfile"), "utf8");
    const sources = [...dockerfile.matchAll(/^COPY\s+--from=\S+\s+(\S*webapps\/console\/build\S*)\s+\S+/gm)].map(
      m => m[1]
    );
    expect(sources.length, "all.Dockerfile copies the management bundle").toBeGreaterThan(0);
    const covers = (source: string, file: string) => {
      if (source.endsWith("/build") || source.endsWith("/build/")) return true; // the whole folder
      const pattern = new RegExp(
        "^" +
          source
            .split("/")
            .pop()!
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*") +
          "$"
      );
      return pattern.test(file);
    };
    const uncovered = written.filter(file => !sources.some(source => covers(source, file)));
    expect(uncovered).toEqual([]);
  });

  it("can hash and verify a password when run from the folder it was built into, with nothing else around it", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    const entry = path.join(out, "entry.ts");
    writeFileSync(
      entry,
      `import { hashPassword, verifyPassword } from ${JSON.stringify(path.join(root, "lib/server/password"))};
       (async () => {
         const stored = await hashPassword("bundle-check");
         console.log(JSON.stringify({ prefix: stored.slice(0, 10), ok: (await verifyPassword(stored, "bundle-check")).ok }));
       })();`
    );
    const outfile = path.join(out, "run", "manage.js");
    execFileSync(esbuild, flags(outfile, entry), { cwd: root, stdio: "pipe" });
    // run it with no node_modules reachable: the image has none that resolves the library for this file
    const result = execFileSync(process.execPath, [outfile], {
      cwd: path.dirname(outfile),
      env: { NODE_ENV: "production", DATABASE_URL: "postgres://x:x@localhost:5432/x", JWT_SECRET: "x" },
      stdio: "pipe",
    }).toString();
    expect(JSON.parse(result.trim().split("\n").pop()!)).toEqual({ prefix: "$argon2id$", ok: true });
    expect(readdirSync(path.dirname(outfile)).some(f => f.endsWith(".node"))).toBe(true);
  });
});
