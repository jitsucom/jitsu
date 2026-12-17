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
 * The folder a Dockerfile stage copies the whole console build folder into, or undefined when the stage does not do exactly that. The only line
 * accepted is `COPY --from=builder /app/webapps/console/build/ <destination ending in a slash>` inside the stage; the destination is resolved
 * against the stage's WORKDIR. Nothing else counts: no wildcard, no single file, no rename, no other stage.
 */
export function pinsBuildFolder(dockerfile: string, stage: string): string | undefined {
  const lines = dockerfile.split("\n");
  const start = lines.findIndex(l => new RegExp(`^FROM\\s+.*\\s+AS\\s+${stage}\\s*$`, "i").test(l));
  if (start < 0) return undefined;
  let end = lines.findIndex((l, i) => i > start && /^FROM\s/i.test(l));
  if (end < 0) end = lines.length;
  let workdir = "/";
  let landed: string | undefined;
  for (const line of lines.slice(start, end)) {
    const wd = /^WORKDIR\s+(\S+)/i.exec(line);
    if (wd) workdir = path.posix.resolve(workdir, wd[1]);
    const copy = /^COPY\s+--from=builder\s+\/app\/webapps\/console\/build\/\s+(\S+\/)\s*$/.exec(line);
    if (copy) landed = path.posix.resolve(workdir, copy[1]);
  }
  return landed;
}

describe("the management CLI bundle (pnpm build:manage)", () => {
  it("builds", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    expect(() => execFileSync(esbuild, flags(path.join(out, "manage.js")), { cwd: root, stdio: "pipe" })).not.toThrow();
  });

  // The image copies the bundle from the builder stage. The .node file has a hash in its name that changes, so it cannot be named in a COPY, and
  // copy rules (wildcards, a destination with or without a trailing slash, renames) are easy to get wrong. So the console stage must hold exactly
  // one form: the whole build folder, both sides ending in a slash, into the folder docker-start-console.sh runs manage.js from. Any other form
  // fails here and is a decision for whoever changes it, with this test.
  it("reaches the Docker image whole: the console stage copies the whole build folder to the folder the start script runs manage.js from", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "manage-bundle-"));
    execFileSync(esbuild, flags(path.join(out, "manage.js")), { cwd: root, stdio: "pipe" });
    const written = readdirSync(out);
    expect(written).toContain("manage.js");
    expect(written.some(f => f.endsWith(".node"))).toBe(true); // the binding is written next to the bundle: the folder copy brings it

    const startScript = readFileSync(path.join(root, "../../docker-start-console.sh"), "utf8");
    const runsFrom = /node\s+(\S+)\/manage\.js/.exec(startScript)?.[1];
    expect(runsFrom, "docker-start-console.sh runs manage.js").toBeTruthy();
    expect(pinsBuildFolder(readFileSync(path.join(root, "../../all.Dockerfile"), "utf8"), "console")).toBe(runsFrom);
  });

  describe("pinsBuildFolder (what the check accepts in a Dockerfile)", () => {
    const stage = (copies: string, workdir = "/app") =>
      `FROM node AS base\nWORKDIR /app\nFROM base AS console\nWORKDIR ${workdir}\n${copies}\nENTRYPOINT ["x"]\nFROM base AS rotor\n`;
    const folder = "COPY --from=builder /app/webapps/console/build/ ./webapps/console/build/";

    it("accepts the whole folder copied to the folder, and gives the folder it lands in", () => {
      expect(pinsBuildFolder(stage(folder), "console")).toBe("/app/webapps/console/build");
      expect(pinsBuildFolder(stage(folder, "/srv"), "console")).toBe("/srv/webapps/console/build");
    });

    it.each([
      [
        "a wildcard to a destination without a slash (Docker makes it one file)",
        "COPY --from=builder /app/webapps/console/build/* ./webapps/console/build",
      ],
      ["a wildcard to a folder", "COPY --from=builder /app/webapps/console/build/* ./webapps/console/build/"],
      [
        "the folder to a destination without a trailing slash",
        "COPY --from=builder /app/webapps/console/build/ ./webapps/console/build",
      ],
      ["manage.js alone", "COPY --from=builder /app/webapps/console/build/manage.js ./webapps/console/build/"],
      [
        "manage.js renamed, and the binding beside it",
        "COPY --from=builder /app/webapps/console/build/manage.js ./webapps/console/build/run.js\nCOPY --from=builder /app/webapps/console/build/*.node ./webapps/console/build/",
      ],
      [
        "the binding in another folder",
        "COPY --from=builder /app/webapps/console/build/manage.js ./webapps/console/build/\nCOPY --from=builder /app/webapps/console/build/*.node ./",
      ],
      [
        "the folder from another stage than the builder",
        "COPY --from=other /app/webapps/console/build/ ./webapps/console/build/",
      ],
      ["no copy of the bundle at all", "COPY --from=builder /app/docker-start-console.sh ./"],
    ])("refuses %s", (_name, copies) => {
      expect(pinsBuildFolder(stage(copies), "console")).toBeUndefined();
    });

    it("refuses the right line when it is in another stage than the console one", () => {
      const text = `${stage(
        "COPY --from=builder /app/docker-start-console.sh ./"
      )}COPY --from=builder /app/webapps/console/build/ ./webapps/console/build/\n`;
      expect(pinsBuildFolder(text, "console")).toBeUndefined();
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
