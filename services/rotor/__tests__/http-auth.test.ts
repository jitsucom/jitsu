import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "juava";
import { authConfigError, createTokenChecker, tokenList } from "../src/lib/http-auth";

describe("rotor auth config", () => {
  it("refuses to start without tokens unless auth is disabled explicitly", () => {
    expect(authConfigError({})).toContain("ROTOR_AUTH_DISABLED");
    expect(authConfigError({ ROTOR_AUTH_TOKENS: "", ROTOR_RAW_AUTH_TOKENS: "" })).toContain("ROTOR_AUTH_DISABLED");
    expect(authConfigError({ ROTOR_AUTH_DISABLED: "false" })).toContain("ROTOR_AUTH_DISABLED");
    expect(authConfigError({ ROTOR_AUTH_DISABLED: "true" })).toBeUndefined();
    expect(authConfigError({ ROTOR_RAW_AUTH_TOKENS: "secret-token" })).toBeUndefined();
    expect(authConfigError({ ROTOR_AUTH_TOKENS: createHash("secret-token") })).toBeUndefined();
  });

  it("lets nobody in without tokens, even with an empty or anonymous token", () => {
    const check = createTokenChecker({});
    expect(check("")).toBe(false);
    expect(check("anything")).toBe(false);
    const emptyVars = createTokenChecker({ ROTOR_AUTH_TOKENS: "", ROTOR_RAW_AUTH_TOKENS: "" });
    expect(emptyVars("")).toBe(false);
    expect(emptyVars("anything")).toBe(false);
  });

  it("opens only with an explicit ROTOR_AUTH_DISABLED and no tokens", () => {
    const open = createTokenChecker({ ROTOR_AUTH_DISABLED: "true" });
    expect(open("")).toBe(true);
    expect(open("anything")).toBe(true);
  });

  it("enforces configured raw tokens, also when auth is flagged as disabled", () => {
    for (const disabled of [undefined, "true"]) {
      const check = createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: "token-a,token-b", ROTOR_AUTH_DISABLED: disabled });
      expect(check("token-a")).toBe(true);
      expect(check("token-b")).toBe(true);
      expect(check("token-c")).toBe(false);
      expect(check("")).toBe(false);
    }
  });

  it("enforces configured hashed tokens, also when auth is flagged as disabled", () => {
    for (const disabled of [undefined, "true"]) {
      const check = createTokenChecker({ ROTOR_AUTH_TOKENS: createHash("token-a"), ROTOR_AUTH_DISABLED: disabled });
      expect(check("token-a")).toBe(true);
      expect(check("token-b")).toBe(false);
      expect(check("")).toBe(false);
    }
  });

  it("ignores empty entries of a token list, so a request without credentials never matches one", () => {
    for (const list of ["secret-token,", ",secret-token", "secret-token,,other-token"]) {
      const check = createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: list });
      expect(check("")).toBe(false);
      expect(check("secret-token")).toBe(true);
    }
    const hashed = createTokenChecker({ ROTOR_AUTH_TOKENS: createHash("secret-token") + "," });
    expect(hashed("")).toBe(false);
    expect(hashed("secret-token")).toBe(true);
  });

  it("treats a list of only empty entries as no tokens", () => {
    for (const list of [",", ",,"]) {
      expect(authConfigError({ ROTOR_RAW_AUTH_TOKENS: list })).toContain("ROTOR_AUTH_DISABLED");
      expect(authConfigError({ ROTOR_AUTH_TOKENS: list })).toContain("ROTOR_AUTH_DISABLED");
      const check = createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: list });
      expect(check("")).toBe(false);
      expect(check("anything")).toBe(false);
    }
  });

  // The same rule as in Go and in the deploy script: an entry that is blank (empty, spaces, a newline) is no token. A list of only such entries holds none.
  it("drops blank entries of a token list, and a list of only blank entries holds no token", () => {
    expect(tokenList(" ,\n,t")).toEqual(["t"]);
    expect(tokenList("a, b,,")).toEqual(["a", " b"]);
    expect(authConfigError({ ROTOR_RAW_AUTH_TOKENS: " , " })).toContain("ROTOR_AUTH_DISABLED");
    expect(authConfigError({ ROTOR_AUTH_TOKENS: "\n," })).toContain("ROTOR_AUTH_DISABLED");
    expect(authConfigError({ ROTOR_RAW_AUTH_TOKENS: ",\n,t" })).toBeUndefined();
    // a blank entry does not match a request without a token either
    expect(createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: " ,t" })("")).toBe(false);
    expect(createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: " ,t" })(" ")).toBe(false);
    expect(createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: " ,t" })("t")).toBe(true);
    // an entry that is not blank is kept as it is: " t" is the token " t"
    expect(createTokenChecker({ ROTOR_RAW_AUTH_TOKENS: " , t" })("t")).toBe(false);
  });

  // JITSU-302, review of 6 Dec 2026: the opt-out is read the same way as the Go services read theirs, in upper case too.
  it("reads the opt-out in any case, as the Go services do", () => {
    for (const value of ["true", "TRUE", "True", "1", "yes", "YES"]) {
      expect(authConfigError({ ROTOR_AUTH_DISABLED: value }), value).toBeUndefined();
      expect(createTokenChecker({ ROTOR_AUTH_DISABLED: value })("anything"), value).toBe(true);
    }
    for (const value of ["", "false", "0", "no", "off", "enabled"]) {
      expect(authConfigError({ ROTOR_AUTH_DISABLED: value }), value).toBeDefined();
    }
  });
});

// The real entrypoint, started as a process. What matters is the ORDER: without tokens rotor ends with the message before it connects to anything, and a
// normally configured rotor gets past the check to the next step. (An earlier version of this test compared the positions of strings in index.ts.)
describe("rotor main, run as a process", () => {
  const rotorDir = path.join(__dirname, "..");
  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  const AUTH_MESSAGE = "No auth tokens provided";
  const CONNECTS = ["Failed to connect to mongodb", "Workspaces store is not configured"];

  function boot(extra: Record<string, string>) {
    // node and the installed tsx, not npx: npx reads the root .npmrc, which puts NODE_OPTIONS=--require=env-preload back, and that preload fills in
    // missing variables from the .env.local files of the developer
    const result = spawnSync(process.execPath, [path.join(rotorDir, "node_modules/tsx/dist/cli.mjs"), "src/index.ts"], {
      cwd: rotorDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BULKER_URL: "http://127.0.0.1:1",
        BULKER_AUTH_KEY: "key",
        KAFKA_BOOTSTRAP_SERVERS: "127.0.0.1:1",
        ...extra,
      },
      encoding: "utf8",
      timeout: 90_000,
    });
    return { status: result.status, output: strip(`${result.stdout}${result.stderr}`) };
  }

  it("ends with the message, before it connects to anything, when no token is configured", () => {
    const { status, output } = boot({});
    expect(status).toBe(1);
    expect(output).toContain(AUTH_MESSAGE);
    for (const next of CONNECTS) {
      expect(output, next).not.toContain(next);
    }
  }, 120_000);

  // The modules of rotor start work when they are imported: with MONGODB_URL set the MongoDB singleton connects, with REPOSITORY_BASE_URL set the repositories
  // fetch. A check inside main() runs after that, so a replica without a token still did the work of a start on every failed start. The check has to be the
  // first thing that runs: the message is the first line rotor prints.
  it("prints the message first, before any dependency starts, when their URLs are configured", () => {
    const { status, output } = boot({
      MONGODB_URL: "mongodb://127.0.0.1:1/jitsu?serverSelectionTimeoutMS=1500",
      REPOSITORY_BASE_URL: "http://127.0.0.1:1/api/admin/export",
      REPOSITORY_AUTH_TOKEN: "x",
    });
    expect(status).toBe(1);
    const lines = output.split("\n").filter(line => line.trim() !== "");
    expect(lines[0]).toContain(AUTH_MESSAGE);
    expect(output).not.toContain("Connecting to MongoDB");
  }, 120_000);

  // LOG_FORMAT=json is read by index.ts after its imports, so the guard, which runs first, has to read it itself: the log collectors of a deployment that
  // asked for JSON must get the startup failure as JSON too (review of 7 Dec 2026).
  it("prints the message as JSON when LOG_FORMAT is json", () => {
    const { status, output } = boot({ LOG_FORMAT: "json" });
    expect(status).toBe(1);
    const first = output.split("\n").find(line => line.trim() !== "")!;
    const entry = JSON.parse(first);
    expect(JSON.stringify(entry)).toContain(AUTH_MESSAGE);
    // and plain text otherwise
    expect(() =>
      JSON.parse(
        boot({})
          .output.split("\n")
          .find(line => line.trim() !== "")!
      )
    ).toThrow();
  }, 120_000);

  // The test controls the environment of the process it starts. A developer who sets ROTOR_RAW_AUTH_TOKENS in ~/.jitsu/.env.local, as the docs say, must not
  // turn "no token" into "a token": the files that pnpm scripts preload are not loaded here.
  it("is not given a token by the .env.local files of the developer", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rotor-home-"));
    try {
      fs.mkdirSync(path.join(home, ".jitsu"));
      fs.writeFileSync(path.join(home, ".jitsu", ".env.local"), "ROTOR_RAW_AUTH_TOKENS=developer-token\n");
      const { status, output } = boot({ HOME: home });
      expect(status).toBe(1);
      expect(output).toContain(AUTH_MESSAGE);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("gets past the check to the next step when a token is configured", () => {
    const { output } = boot({ ROTOR_RAW_AUTH_TOKENS: "t" });
    expect(output).not.toContain(AUTH_MESSAGE);
    expect(output).toContain(CONNECTS[0]);
  }, 120_000);

  it("gets past the check when auth is disabled explicitly, in upper case too", () => {
    // the warning that it runs open is printed later, once rotor has connected: this environment has nothing to connect to
    const { output } = boot({ ROTOR_AUTH_DISABLED: "TRUE" });
    expect(output).not.toContain(AUTH_MESSAGE);
    expect(output).toContain(CONNECTS[0]);
  }, 120_000);
});
