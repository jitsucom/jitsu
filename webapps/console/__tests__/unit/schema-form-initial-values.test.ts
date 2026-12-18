import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: the form writes the default of a missing field into the object it renders, and does it while rendering. A saved
// row of a list that holds a mask is restored and compared by the server as a whole, so a key the form added to it made it
// "a changed list": even renaming the service needed the list entered again. The rows of a list that hold a mask are left
// as they were; every other object gets its defaults as before.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";
import { defaultDeferred, initialValueFor, shownValueFor } from "../../lib/schema/masked-errors";

const flag = { type: "boolean", default: true };

describe("initialValueFor", () => {
  it("writes the default of a missing field", () => {
    expect(initialValueFor({}, "flag", flag, [])).toEqual({ value: true });
    expect(initialValueFor(undefined, "flag", flag)).toEqual({ value: true });
  });

  it("writes nothing when the field has a value, or no default", () => {
    expect(initialValueFor({ flag: false }, "flag", flag, [])).toBeUndefined();
    expect(initialValueFor({}, "name", { type: "string" }, [])).toBeUndefined();
  });

  it("leaves the default out of a row of a list that holds a mask", () => {
    const row = { token: MASKED_SECRET };
    expect(initialValueFor(row, "flag", flag, ["stores", "0"])).toBeUndefined();
    expect(initialValueFor(row, "flag", flag, ["groups", "2", "stores", "10"])).toBeUndefined();
  });

  it("still writes the default into a row of a list that holds no mask", () => {
    expect(initialValueFor({ token: "T" }, "flag", flag, ["stores", "0"])).toEqual({ value: true });
  });

  it("still writes the default into an object outside a list, even when it holds a mask", () => {
    expect(initialValueFor({ token: MASKED_SECRET }, "flag", flag, [])).toEqual({ value: true });
    expect(initialValueFor({ token: MASKED_SECRET }, "flag", flag, ["credentials"])).toEqual({ value: true });
    expect(initialValueFor({ token: MASKED_SECRET }, "flag", flag, ["stores10"])).toEqual({ value: true });
  });

  it("writes the constant of a field, as before", () => {
    const mode = { type: "string", const: "a" };
    expect(initialValueFor({}, "mode", mode, ["stores", "0"])).toEqual({ value: "a" });
    expect(initialValueFor({ mode: "a" }, "mode", mode, [])).toBeUndefined();
  });
});

describe("a default the form leaves out of a masked list row", () => {
  const row = { token: MASKED_SECRET };

  it("is still what the field shows", () => {
    expect(defaultDeferred(row, "flag", flag, ["stores", "0"])).toBe(true);
    expect(shownValueFor(row, "flag", flag, ["stores", "0"])).toBe(true);
  });

  it("shows the value the row has, a typed one included", () => {
    expect(shownValueFor({ ...row, flag: false }, "flag", flag, ["stores", "0"])).toBe(false);
    expect(defaultDeferred({ ...row, flag: false }, "flag", flag, ["stores", "0"])).toBe(false);
  });

  it("is not deferred where the form writes it, so the object holds what the field shows", () => {
    expect(defaultDeferred({ token: "T" }, "flag", flag, ["stores", "0"])).toBe(false);
    expect(defaultDeferred(row, "flag", flag, ["credentials"])).toBe(false);
    expect(shownValueFor({}, "flag", flag, [])).toBeUndefined();
  });

  it("is deferred exactly when the form does not write it", () => {
    const cases: [any, string[]][] = [
      [row, ["stores", "0"]],
      [{ token: "T" }, ["stores", "0"]],
      [row, []],
      [row, ["credentials"]],
      [{}, ["stores", "3"]],
    ];
    for (const [obj, path] of cases) {
      expect(defaultDeferred(obj, "flag", flag, path)).toBe(initialValueFor(obj, "flag", flag, path) === undefined);
    }
  });

  it("is no default when the field has none", () => {
    expect(defaultDeferred(row, "name", { type: "string" }, ["stores", "0"])).toBe(false);
    expect(shownValueFor(row, "name", { type: "string" }, ["stores", "0"])).toBeUndefined();
  });
});

describe("the row the server receives", () => {
  const PKG = "airbyte/source-form-defaults";
  const secret = { type: "string", airbyte_secret: true };
  const spec = {
    specs: {
      connectionSpecification: {
        type: "object",
        properties: {
          stores: { type: "array", items: { type: "object", properties: { token: secret, flag } } },
        },
      },
    },
  };
  const service = (credentials: any) => ({
    id: "svc1",
    workspaceId: "ws1",
    type: "service",
    package: PKG,
    version: "1.0.0",
    credentials,
  });
  const stored = service({ stores: [{ token: "T1" }] });
  beforeEach(() => mocks.findUnique.mockReset());

  async function check(submitted: any) {
    mocks.findUnique.mockImplementation(async () => spec);
    const unmasked = unmaskSecretsFromOriginal(
      submitted,
      stored,
      stored,
      await serviceUnmaskOptions("service", stored, submitted)
    );
    return applyServiceSpecDefaults("service", unmasked, stored);
  }

  it("is the saved row when the form leaves its defaults out", async () => {
    // what the form submits for an untouched row: the row as it was read, plus what the form writes into it
    const row = { token: MASKED_SECRET };
    const added = initialValueFor(row, "flag", flag, ["stores", "0"]);
    const submitted = service({ stores: [added ? { ...row, flag: added.value } : row] });
    const result = await check(submitted);
    expect(result.credentials.stores[0].token).toBe("T1");
  });

  it("was refused as an edited list when the form added the default", async () => {
    const submitted = service({ stores: [{ token: MASKED_SECRET, flag: true }] });
    await expect(check(submitted)).rejects.toThrow(/the list was changed/);
  });
});
