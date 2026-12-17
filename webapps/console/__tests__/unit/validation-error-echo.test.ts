import { beforeEach, describe, expect, it, vi } from "vitest";

// Validation errors raised outside the API wrapper: what an ApiError carries goes to the caller and to the log, so it must not
// hold what was sent. (The wrapper itself is covered by api-validation-errors.test.ts.)
const SECRET = "SECRET-VALUE-314-abcdef";

const captured = vi.hoisted(() => ({ handlers: {} as Record<string, any>, last: "" }));
vi.mock("../../lib/api", () => {
  const chain: any = new Proxy(
    {},
    {
      get: (_target, prop: string) => {
        if (prop === "toNextApiHandler") return () => undefined;
        if (prop === "handler")
          return (fn: unknown) => {
            captured.handlers[captured.last] = fn;
            return chain;
          };
        return () => {
          captured.last = prop;
          return chain;
        };
      },
    }
  );
  return { createRoute: () => chain, verifyAccessWithRole: vi.fn() };
});
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));

import "../../pages/api/[workspaceId]/config/profile-builder";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";

async function failure(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (e: any) {
    return { status: e.status as number, text: `${e.message}\n${JSON.stringify(e.responseObject)}`, error: e };
  }
  throw new Error("expected the call to fail");
}

describe("profile builder with an invalid body", () => {
  beforeEach(() => {
    expect(captured.handlers.POST).toBeTypeOf("function");
  });

  it("answers 400 and names the failing field, without echoing the body", async () => {
    const r = await failure(() =>
      captured.handlers.POST({
        body: { profileBuilder: { name: SECRET, destinationId: 5 }, code: "x" },
        user: {},
        req: {},
        query: { workspaceId: "w1" },
      })
    );
    expect(r.text).not.toContain(SECRET);
    expect(r.text).toContain("destinationId");
    expect(r.status).toBe(400);
  });
});

describe("connection options and sync options that fail validation", () => {
  const service = new ConfigObjectsService({ prisma: {} as any });

  // A stream name is chosen by the caller and ends up in the path of the issue. It must not bring a line break or a terminal
  // control character into the message, which the handler writes to the text log: that would add or alter log lines.
  it("keep line breaks and terminal control characters of a stream name out of the message", async () => {
    const hostile = [
      "a\nFORGED log line",
      "b\r\nFORGED",
      "c\u001b[31mred",
      "d\u009bcsi",
      "e\u2028sep",
      "f\u0000nul",
      "g\u007fdel",
    ];
    for (const name of hostile) {
      const r = await failure(() =>
        (service as any).validateLinkData("w1", "sync", "d1", { streams: { [name]: { sync_mode: "nope" } } })
      );
      expect(r.status).toBe(400);
      expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(r.error.message), JSON.stringify(name)).toBe(false);
      // the caller can still tell which stream it was
      expect(r.error.message).toContain(name.slice(0, 1));
      expect(r.error.message).toContain("sync_mode");
    }
  });

  // The path in the response is for a program: it has to name the exact key that failed. Two different keys (a real tab, and the
  // text backslash-u-0009) must not end up with the same path.
  it("keep the exact stream key in the paths of the response, for keys that differ only by a control character", async () => {
    const tab = "s\tx";
    const literal = "s\\u0009x";
    const r = await failure(() =>
      (service as any).validateLinkData("w1", "sync", "d1", {
        streams: { [tab]: { sync_mode: "nope" }, [literal]: { sync_mode: "full_refresh" } },
      })
    );
    expect(r.status).toBe(400);
    const paths = r.error.responseObject.zodError.issues.map((i: any) => i.path);
    expect(paths.some((p: any[]) => p[1] === tab)).toBe(true);
    expect(paths.some((p: any[]) => p[1] === literal)).toBe(false);
    // the message is text for a log, and still carries no raw control character
    expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(r.error.message)).toBe(false);
  });

  it("do not repeat an enum value in the message or in the response", async () => {
    const r = await failure(() =>
      (service as any).validateLinkData("w1", "sync", "d1", { streams: {}, schemaChanges: SECRET })
    );
    expect(r.status).toBe(400);
    expect(r.text).toContain("schemaChanges");
    expect(r.text).not.toContain(SECRET);
  });
});
