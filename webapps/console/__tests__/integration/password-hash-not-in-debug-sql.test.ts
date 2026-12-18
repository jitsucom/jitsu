import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash as tokenHash, randomId } from "juava";
import { deps } from "./support/harness";

// JITSU-296: with CONSOLE_DATABASE_DEBUG the Prisma query listener logs every statement with its bound parameters. The rewrite of an old password hash binds
// the old hash and the new one, so anybody who reads those logs would keep the fast hash of a password that was just upgraded. The log of the statement
// must not carry them. Everything handed to the server logger is recorded here, as in secrets-in-logs.test.ts.

// The Prisma client is a process-wide singleton that reads the flag when it is created, so the flag is set before anything is imported.
vi.hoisted(() => {
  vi.stubEnv("CONSOLE_DATABASE_DEBUG", "true");
});

const recorded = vi.hoisted(() => {
  const lines: string[] = [];
  const text = (v: unknown): string => {
    if (v instanceof Error) return `${v.name}: ${v.message}${v.stack ? "\n" + v.stack : ""}`;
    if (typeof v === "string") return v;
    try {
      return JSON.stringify(v) ?? String(v);
    } catch {
      return String(v);
    }
  };
  const makeLog = () => {
    const builder = (level: string) => {
      let cause: unknown;
      const b: any = {
        log: (message: string, ...args: unknown[]) =>
          lines.push([level, message, ...args.map(text), cause === undefined ? "" : text(cause)].join(" | ")),
        withCause: (c: unknown) => {
          cause = c;
          return b;
        },
      };
      return b;
    };
    return {
      atDebug: () => builder("debug"),
      atInfo: () => builder("info"),
      atWarn: () => builder("warn"),
      atError: () => builder("error"),
    };
  };
  return { lines, makeLog };
});
vi.mock("../../lib/server/log", async importOriginal => ({
  ...(await importOriginal<typeof import("../../lib/server/log")>()),
  getServerLog: () => recorded.makeLog(),
}));
vi.mock("juava", async importOriginal => ({
  ...(await importOriginal<typeof import("juava")>()),
  getLog: () => recorded.makeLog(),
}));

let authorize: (credentials: { username: string; password: string }) => Promise<any>;
beforeEach(() => {
  recorded.lines.length = 0;
});
afterEach(() => vi.unstubAllEnvs());

beforeAll(async () => {
  vi.stubEnv("ENABLE_CREDENTIALS_LOGIN", "true");
  vi.resetModules();
  const { nextAuthConfig } = await import("../../lib/nextauth.config");
  const provider: any = nextAuthConfig.providers.find((p: any) => p.id === "credentials");
  expect(provider, "credentials login is enabled by ENABLE_CREDENTIALS_LOGIN").toBeTruthy();
  authorize = provider.options.authorize;
});

describe("the SQL debug log and password hashes", () => {
  it("does not repeat the old or the new hash when a login rewrites an old hash", async () => {
    const legacy = tokenHash("debug-sql-pass");
    const email = `debug-sql-${randomId(8).toLowerCase()}@example.com`;
    const user = await deps().prisma.userProfile.create({
      data: {
        email,
        name: "Debug SQL User",
        externalId: email,
        loginProvider: "credentials",
        password: { create: { hash: legacy } },
      },
    });
    recorded.lines.length = 0;

    expect(await authorize({ username: email, password: "debug-sql-pass" })).toMatchObject({ id: user.id });
    const rewritten = (await deps().prisma.userPassword.findFirstOrThrow({ where: { userId: user.id } })).hash;
    expect(rewritten).toMatch(/^\$argon2id\$/);

    const all = recorded.lines.join("\n");
    // the control: the listener is on and the rewrite was logged, so the absence below means something
    expect(all, "the listener should have logged the statement that rewrites the hash").toMatch(
      /SQL executed.*UserPassword/
    );
    expect(all, "the old hash is in the SQL debug log").not.toContain(legacy);
    expect(all, "the new hash is in the SQL debug log").not.toContain(rewritten);
    expect(all, "an argon2id hash is in the SQL debug log").not.toContain("$argon2id$");
  });

  // The listener does not know which statement it is looking at, only the table: any statement on the password table keeps its parameters out of the log
  // (a password change, a new user), and a statement on another table keeps them, because they are what a developer reads the log for.
  it("keeps the parameters of every statement on the password table out of the log, and those of other tables in it", async () => {
    const email = `debug-sql-${randomId(8).toLowerCase()}@example.com`;
    const created = "CREATED-HASH-" + randomId(12);
    const changed = "CHANGED-HASH-" + randomId(12);
    const name = "Visible Name " + randomId(8);
    recorded.lines.length = 0;
    const user = await deps().prisma.userProfile.create({
      data: { email, name, externalId: email, loginProvider: "credentials", password: { create: { hash: created } } },
    });
    await deps().prisma.userPassword.update({ where: { userId: user.id }, data: { hash: changed } });
    const all = recorded.lines.join("\n");
    expect(all, "the statements on the password table should have been logged").toMatch(/SQL executed.*UserPassword/);
    expect(all, "the hash of a new user is in the SQL debug log").not.toContain(created);
    expect(all, "the hash of a password change is in the SQL debug log").not.toContain(changed);
    expect(all, "the parameters of a statement on another table should still be logged").toContain(name);
  });
});
