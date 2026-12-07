import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "juava";
import { authConfigError, createTokenChecker } from "../src/lib/http-auth";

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
    const result = spawnSync("npx", ["tsx", "src/index.ts"], {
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
