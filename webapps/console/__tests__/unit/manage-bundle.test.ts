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

/**
 * For each of `files` (built into the console `build/` folder), the full paths it ends up at through the COPY lines of one stage of a Dockerfile.
 * A folder copy (source ending in /build or /build/) brings every file into the destination folder under its own name; a file or a pattern brings
 * the files it matches (a destination ending in / is a folder, so the name is kept; any other destination of a plain file is the new file name).
 * Destinations are resolved against the stage's WORKDIR. The name matters: the start script runs manage.js by name, and the bundle loads the
 * binding by its own name.
 */
export function landing(dockerfile: string, stage: string, files: string[]): Record<string, string[]> {
  const lines = dockerfile.split("\n");
  const start = lines.findIndex(l => new RegExp(`^FROM\\s+.*\\s+AS\\s+${stage}\\s*$`, "i").test(l));
  if (start < 0) return {};
  let end = lines.findIndex((l, i) => i > start && /^FROM\s/i.test(l));
  if (end < 0) end = lines.length;
  let workdir = "/";
  const result: Record<string, string[]> = {};
  for (const line of lines.slice(start, end)) {
    const wd = /^WORKDIR\s+(\S+)/i.exec(line);
    if (wd) workdir = path.posix.resolve(workdir, wd[1]);
    const copy = /^COPY\s+(?:--\S+\s+)*(\S+)\s+(\S+)\s*$/i.exec(line);
    if (!copy || !/webapps\/console\/build/.test(copy[1])) continue;
    const [, source, destination] = copy;
    const resolved = path.posix.resolve(workdir, destination);
    const wholeFolder = source.endsWith("/build") || source.endsWith("/build/");
    const baseName = path.posix.basename(source);
    const pattern = new RegExp("^" + baseName.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    for (const file of files) {
      if (!wholeFolder && !pattern.test(file)) continue;
      // a folder, a wildcard or a destination ending in / keeps the name; a plain file copied to a plain name takes that name
      const renamed = !wholeFolder && !baseName.includes("*") && !destination.endsWith("/");
      const target = renamed ? resolved : path.posix.join(resolved, file);
      (result[file] ??= []).includes(target) || result[file].push(target);
    }
  }
  return result;
}

describe("the management CLI bundle (pnpm build:manage)", () => {
  it("builds", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    expect(() => execFileSync(esbuild, flags(path.join(out, "manage.js")), { cwd: root, stdio: "pipe" })).not.toThrow();
  });

  // The image copies the bundle from the builder stage. The .node file has a hash in its name that changes, so it cannot be named in a COPY:
  // the folder is copied, or the pattern has to match it. A file that is built but not copied, or copied to another folder than manage.js, is a
  // bundle that fails to load in the image (it loads the binding by a relative path).
  it("reaches the Docker image whole: every file the build writes lands in the folder that docker-start-console.sh runs manage.js from", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    execFileSync(esbuild, flags(path.join(out, "manage.js")), { cwd: root, stdio: "pipe" });
    const written = readdirSync(out);
    expect(written).toContain("manage.js");
    expect(written.some(f => f.endsWith(".node"))).toBe(true);

    const startScript = readFileSync(path.join(root, "../../docker-start-console.sh"), "utf8");
    const runsFrom = /node\s+(\S+)\/manage\.js/.exec(startScript)?.[1];
    expect(runsFrom, "docker-start-console.sh runs manage.js").toBeTruthy();

    const dockerfile = readFileSync(path.join(root, "../../all.Dockerfile"), "utf8");
    const landed = landing(dockerfile, "console", written);
    for (const file of written) {
      // the full path, name included: the start script runs manage.js by its name, and the bundle loads the binding by its own name
      expect(landed[file], `${file} is copied into the console stage, under its own name`).toEqual([
        `${runsFrom}/${file}`,
      ]);
    }
  });

  describe("landing (what the check reads from a Dockerfile)", () => {
    const stage = (copies: string) =>
      `FROM node AS base\nWORKDIR /app\nFROM base AS console\nWORKDIR /app\n${copies}\nENTRYPOINT ["x"]\nFROM base AS rotor\n`;
    const files = ["manage.js", "argon2.linux-x64-gnu-AB12.node"];
    const build = "/app/webapps/console/build";

    it("accepts the folder copied into the folder the start script runs from, every file under its own name", () => {
      const copies = "COPY --from=builder /app/webapps/console/build/ ./webapps/console/build/";
      expect(landing(stage(copies), "console", files)).toEqual({
        "manage.js": [`${build}/manage.js`],
        "argon2.linux-x64-gnu-AB12.node": [`${build}/argon2.linux-x64-gnu-AB12.node`],
      });
    });

    it("sees a binding that goes to another folder than manage.js", () => {
      const copies = [
        "COPY --from=builder /app/webapps/console/build/manage.js ./webapps/console/build/",
        "COPY --from=builder /app/webapps/console/build/*.node ./",
      ].join("\n");
      expect(landing(stage(copies), "console", files)).toEqual({
        "manage.js": [`${build}/manage.js`],
        "argon2.linux-x64-gnu-AB12.node": ["/app/argon2.linux-x64-gnu-AB12.node"],
      });
    });

    it("sees a file that is renamed on the way: the start script runs manage.js by its name", () => {
      const copies = [
        "COPY --from=builder /app/webapps/console/build/manage.js ./webapps/console/build/run.js",
        "COPY --from=builder /app/webapps/console/build/*.node ./webapps/console/build/",
      ].join("\n");
      expect(landing(stage(copies), "console", files)).toEqual({
        "manage.js": [`${build}/run.js`],
        "argon2.linux-x64-gnu-AB12.node": [`${build}/argon2.linux-x64-gnu-AB12.node`],
      });
    });

    it("sees a binding that is not copied at all, and ignores a copy made in another stage", () => {
      const copies = "COPY --from=builder /app/webapps/console/build/manage.js ./webapps/console/build/";
      const other = `${stage(copies)}COPY --from=builder /app/webapps/console/build/ ./webapps/console/build/\n`;
      expect(landing(other, "console", files)["argon2.linux-x64-gnu-AB12.node"]).toBeUndefined();
    });

    it("follows a different working directory and a file copied to a file name", () => {
      const text =
        "FROM base AS console\nWORKDIR /srv\nCOPY --from=builder /app/webapps/console/build/manage.js ./cli/run.js\n";
      expect(landing(text, "console", ["manage.js"])).toEqual({ "manage.js": ["/srv/cli/run.js"] });
    });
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
