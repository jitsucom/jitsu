import { describe, expect, it, vi } from "vitest";

// JITSU-321: the export name comes from the URL and the map it is looked up in is a plain object, so a name every object
// has (`constructor`, `toString`) used to find a function on the prototype and crash on its first use. An unknown name
// is a 404 that names it. The module is imported as it is; nothing here reaches a database or a warehouse.
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));
vi.mock("../../lib/nextauth.config", () => ({ nextAuthConfig: { secret: "test" } }));

import { getExport } from "../../pages/api/admin/export/[name]/index";

describe("getExport", () => {
  it.each(["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf", "isPrototypeOf"])(
    "answers 404 for the inherited name %s",
    name => {
      expect(() => getExport(name)).toThrowError(
        expect.objectContaining({ status: 404, message: `Export ${name} not found` })
      );
    }
  );

  it("answers 404 for a name that is not an export", () => {
    expect(() => getExport("no-such-export")).toThrowError(
      expect.objectContaining({ status: 404, message: "Export no-such-export not found" })
    );
  });

  it.each(["bulker-connections", "rotor-connections", "functions", "streams-with-destinations"])(
    "still finds the export %s",
    name => {
      expect(getExport(name)).toMatchObject({ name });
    }
  );
});
