import { describe, expect, it, vi } from "vitest";

// JITSU-321: a create whose caller-supplied id is already taken is a 409 for the caller. Only that one database error is
// translated: another unique violation, another Prisma error or a non-database error is not "the id is taken" and stays
// an unexpected failure.
vi.mock("../../lib/server/db", () => ({ db: { prisma: () => ({}) } }));

import { isConfigObjectIdTaken } from "../../lib/server/config-objects-service";

const prismaError = (code: string, meta: unknown) => Object.assign(new Error("db"), { code, meta });

describe("isConfigObjectIdTaken", () => {
  it("is true for the primary key of ConfigurationObject", () => {
    expect(isConfigObjectIdTaken(prismaError("P2002", { modelName: "ConfigurationObject", target: ["id"] }))).toBe(
      true
    );
  });

  it.each([
    [
      "a unique violation on another field",
      prismaError("P2002", { modelName: "ConfigurationObject", target: ["name"] }),
    ],
    ["a unique violation on another model", prismaError("P2002", { modelName: "Workspace", target: ["id"] })],
    ["a unique violation without meta", prismaError("P2002", undefined)],
    ["a foreign key violation", prismaError("P2003", { modelName: "ConfigurationObject", target: ["id"] })],
    ["a plain error", new Error("boom")],
    ["a string", "P2002"],
    ["null", null],
    ["undefined", undefined],
  ])("is false for %s", (_name, error) => {
    expect(isConfigObjectIdTaken(error)).toBe(false);
  });
});
