import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { test as runExtensionTests } from "../src/commands/test";

describe("jitsu-cli test", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jitsu-extension-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "extension", devDependencies: { "jitsu-cli": "*" } })
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(["node_modules/jest", "node_modules/ts-jest/node_modules/jest"])(
    "loads the extension runner from %s",
    async location => {
      if (location === "node_modules/jest") {
        writeFileSync(
          join(dir, "package.json"),
          JSON.stringify({ name: "extension", devDependencies: { "jitsu-cli": "*", jest: "^30" } })
        );
      }
      mkdirSync(join(dir, "node_modules/ts-jest"), { recursive: true });
      writeFileSync(join(dir, "node_modules/ts-jest/index.js"), "");
      mkdirSync(join(dir, location), { recursive: true });
      const result = join(dir, "args.json");
      writeFileSync(
        join(dir, location, "index.js"),
        `exports.run = args => require("node:fs").writeFileSync(${JSON.stringify(result)}, JSON.stringify(args))`
      );

      await runExtensionTests({ dir: relative(process.cwd(), dir) });

      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual([
        "--passWithNoTests",
        "--projects",
        dir,
        "--preset",
        "ts-jest",
      ]);
    }
  );

  it("explains how to install missing test dependencies", async () => {
    // Block fallback to the workspace's ts-jest via pnpm's NODE_PATH.
    mkdirSync(join(dir, "node_modules/ts-jest"), { recursive: true });
    writeFileSync(join(dir, "node_modules/ts-jest/package.json"), JSON.stringify({ exports: {} }));
    await expect(runExtensionTests({ dir })).rejects.toThrow("Install jest and ts-jest");
  });
});
