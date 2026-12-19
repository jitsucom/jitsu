import { describe, expect, it } from "vitest";
import { MASKED_SECRET } from "../../lib/schema/destinations";
import { defaultDeferred, initialValueFor, shownValueFor } from "../../lib/schema/masked-errors";

// JITSU-284: two gaps of the rule that leaves the defaults of a saved row (a row of a list that holds a mask) to the server,
// found in review of it:
// - a default of `0`, `false` or an empty text is a default (Ajv applies it), but the form tested the default for being
//   truthy, so the field showed nothing and could show "Required" for what the server fills in;
// - an object the row does not have is given no defaults by Ajv for its fields (Ajv adds them only to an object that
//   exists), so the form must not show them as if the row had them. An object with a default of its own is shown with it.

const nested = ["accounts", "0", "settings"];
const row = { token: MASKED_SECRET };

describe("a default that is not truthy, in a saved row", () => {
  it.each([
    ["0", { type: "integer", default: 0 }, 0],
    ["false", { type: "boolean", default: false }, false],
    ["an empty text", { type: "string", default: "" }, ""],
  ])("is left out of the row and shown (%s)", (_label, field, shown) => {
    expect(defaultDeferred({}, "f", field, nested, true)).toBe(true);
    expect(initialValueFor({}, "f", field, nested, true)).toBeUndefined();
    expect(shownValueFor({}, "f", field, nested, true)).toBe(shown);
  });

  it("shows the value the field has over its default", () => {
    expect(shownValueFor({ f: 7 }, "f", { type: "integer", default: 0 }, nested, true)).toBe(7);
  });

  it("is no default when the field has none", () => {
    expect(defaultDeferred({}, "f", { type: "integer" }, nested, true)).toBe(false);
    expect(shownValueFor({}, "f", { type: "integer" }, nested, true)).toBeUndefined();
  });

  it("is left to the form outside a saved row, as before", () => {
    expect(defaultDeferred({}, "f", { type: "integer", default: 0 }, ["settings"], false)).toBe(false);
  });
});

describe("the fields of an object that a saved row does not have", () => {
  const retries = { type: "integer", default: 3 };

  it("show no default, and none is written", () => {
    expect(shownValueFor(undefined, "retries", retries, nested, true)).toBeUndefined();
    expect(shownValueFor(null, "retries", retries, nested, true)).toBeUndefined();
    expect(initialValueFor(undefined, "retries", retries, nested, true)).toBeUndefined();
  });

  it("show the default once the object is there", () => {
    expect(shownValueFor({}, "retries", retries, nested, true)).toBe(3);
  });

  it("show the default of the object, and then the defaults of its fields", () => {
    const settings = { type: "object", default: {} };
    const shownSettings = shownValueFor(row, "settings", settings, ["accounts", "0"]);
    expect(shownSettings).toEqual({});
    expect(shownValueFor(shownSettings, "retries", retries, nested, true)).toBe(3);
  });

  it("still get the default outside a saved row", () => {
    expect(shownValueFor(undefined, "retries", retries, ["settings"], false)).toBeUndefined();
    expect(initialValueFor(undefined, "retries", retries, ["settings"], false)).toEqual({ value: 3 });
  });
});
