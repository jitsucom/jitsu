import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// JITSU-302: secrets and personal data must not reach the logs. Everything the code hands to its loggers is recorded.

const recorded = vi.hoisted(() => {
  const lines: string[] = [];
  const text = (v: unknown): string => {
    // the logger prints the stack of a cause, which can hold what the message no longer does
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
vi.mock("juava", async importOriginal => ({
  ...(await importOriginal<typeof import("juava")>()),
  getLog: () => recorded.makeLog(),
}));

beforeEach(() => {
  recorded.lines.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe("the Kafka SASL setup", () => {
  it("does not log the password, only which mechanism and user", async () => {
    const { connectToKafka } = await import("../src/lib/kafka-config");
    connectToKafka({
      defaultAppId: "secrets-test",
      brokers: ["localhost:9"],
      sasl: { mechanism: "plain", username: "kafka-user", password: "KAFKA-PASSWORD-VALUE-1" } as any,
    });
    const line = recorded.lines.find(l => /SASL/.test(l));
    expect(line, "the SASL setup was not logged").toBeDefined();
    expect(recorded.lines.join("\n")).not.toContain("KAFKA-PASSWORD-VALUE-1");
    expect(line).toContain("kafka-user");
    expect(line).toContain("plain");
  });
});

describe("the profile builder's result", () => {
  it("is described by its size, not printed", async () => {
    const { describeProfileResult } = await import("../src/lib/profile-log");
    const profile = {
      traits: { email: "private@person.example", name: "Private Person" },
      anonymousId: "anon-1",
      n: 3,
    };
    const text = describeProfileResult(profile);
    expect(text).not.toContain("private@person.example");
    expect(text).not.toContain("Private Person");
    expect(text).toMatch(/3 top-level field/);
    expect(text).toMatch(/\d+ bytes/);
  });

  it("copes with an empty or non-object result", async () => {
    const { describeProfileResult } = await import("../src/lib/profile-log");
    expect(describeProfileResult({})).toMatch(/0 top-level field/);
    expect(describeProfileResult(null)).toMatch(/0 top-level field/);
    expect(describeProfileResult("text")).toMatch(/0 top-level field/);
  });

  it("is what the builder logs: no log call in builder.ts serializes the result", () => {
    const source = readFileSync(path.join(__dirname, "../src/lib/builder.ts"), "utf8");
    expect(source).toContain("describeProfileResult(");
    // anywhere in the file, not only up to the first closing parenthesis: the old pattern `\.log\([^)]*JSON\.stringify\(result\)`
    // stopped at the `)` of `ms.elapsedMs()` and did not match the leak this PR fixed
    expect(source).not.toMatch(/JSON\.stringify\(result\)/);
  });
});

describe("a database query that fails", () => {
  const VALUE = "ROTOR-PARAM-secret-VALUE-5";

  // what node-postgres throws for a rejected parameter: the message quotes the value, and the stack repeats the message
  function pgError(message: string) {
    const e: any = new Error(message);
    e.name = "error";
    e.severity = "ERROR";
    e.code = "22P02";
    e.position = "8";
    return e;
  }

  // runs streamQuery against a pool whose cursor fails the way the test says, and returns the error that comes out
  async function run(opts: { readError?: Error; handlerError?: Error }) {
    const { db } = await import("../src/lib/db");
    vi.spyOn(db, "pgPool").mockReturnValue({
      connect: async () => ({
        query: () => {
          let served = false;
          return {
            read: async () => {
              if (opts.readError) throw opts.readError;
              if (served) return [];
              served = true;
              return [{ n: 1 }];
            },
            close: (cb: () => void) => cb(),
          };
        },
        release: () => {},
      }),
    } as any);
    return db
      .pgHelper()
      .streamQuery("select $1::int as n", [VALUE], () => {
        if (opts.handlerError) throw opts.handlerError;
      })
      .then(
        () => undefined,
        (e: any) => e
      );
  }

  it("throws a plain error that does not quote the parameter and has no cause", async () => {
    const err = await run({ readError: pgError(`invalid input syntax for type integer: "${VALUE}"`) });
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Error executing the query. See query in logs");
    expect(err.cause).toBeUndefined();
    expect(`${err.message}\n${err.stack}`).not.toContain(VALUE);
  });

  it("logs what kind of failure it was, with the stack frames but not the message or a parameter value", async () => {
    await run({ readError: pgError(`invalid input syntax for type integer: "${VALUE}"`) });
    const line = recorded.lines.find(l => /Error executing query/.test(l));
    expect(line, "the failure was not logged").toBeDefined();
    expect(line).toContain("select $1::int");
    expect(line).toMatch(/1 param/i);
    expect(line).toContain('"code":"22P02"');
    expect(line).toMatch(/"stack":"\s+at /);
    expect(line).not.toContain("invalid input syntax");
    expect(recorded.lines.join("\n")).not.toContain(VALUE);
  });

  it("does not log or return the message of an error thrown by the row handler either", async () => {
    const HANDLER_VALUE = "ROTOR-HANDLER-secret-VALUE-6";
    const err = await run({ handlerError: new Error(`handler failed for ${HANDLER_VALUE}`) });
    expect(err.message).toBe("Error executing the query. See query in logs");
    expect(`${err.message}\n${err.stack}`).not.toContain(HANDLER_VALUE);
    expect(recorded.lines.join("\n")).not.toContain(HANDLER_VALUE);
  });

  it("does not let through a value that is shaped like a stack frame", async () => {
    const FRAME_VALUE = "ROTOR-FRAME-SHAPED-secret-VALUE-7";
    await run({ readError: pgError(`bad value\n    at ${FRAME_VALUE} (file.ts:1:1)`) });
    expect(recorded.lines.join("\n")).not.toContain(FRAME_VALUE);
  });
});
