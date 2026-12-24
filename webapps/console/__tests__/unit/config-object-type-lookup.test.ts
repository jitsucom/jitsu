import { describe, expect, it, vi } from "vitest";

// JITSU-321: the config object type usually comes from a URL. The strict lookup used to index its registry with the bare
// string, so `constructor` or `toString` resolved a function from the prototype and crashed later, and a name that is not
// a type threw a plain Error (a generic 500 in production). It is now a 400 that lists the types, for every caller.
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));

import { getAllConfigObjectTypeNames, getConfigObjectType } from "../../lib/schema/config-objects";

describe("getConfigObjectType", () => {
  it.each(["no-such-type", "constructor", "toString", "hasOwnProperty", "__proto__", "valueOf", ""])(
    "answers 400 for %j, and lists the types",
    name => {
      let error: any;
      try {
        getConfigObjectType(name);
      } catch (e) {
        error = e;
      }
      expect(error).toMatchObject({
        status: 400,
        message: expect.stringMatching(/^Unknown resource type '.*'\. Known types: /),
      });
      for (const known of getAllConfigObjectTypeNames()) expect(error.message).toContain(known);
    }
  );

  it("keeps a very long name out of the message", () => {
    let message = "";
    try {
      getConfigObjectType("z".repeat(5000));
    } catch (e: any) {
      message = e.message;
    }
    expect(message.length).toBeLessThan(400);
  });

  it.each(getAllConfigObjectTypeNames())("still returns the type %s, with its defaults filled in", name => {
    const type = getConfigObjectType(name);
    expect(type.schema).toBeDefined();
    expect(typeof type.inputFilter).toBe("function");
    expect(typeof type.narrowSchema).toBe("function");
  });
});
