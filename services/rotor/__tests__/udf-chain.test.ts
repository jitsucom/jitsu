import { describe, expect, it } from "vitest";
import { mapDiff } from "../src/lib/device-events";
import { deepCopy } from "../src/lib/udf-chain";

describe("UDF event copies", () => {
  it("preserves own __proto__ data without changing the copy's prototype", () => {
    const original = JSON.parse('{"__proto__":"root","properties":{"__proto__":{"id":1}}}');
    const event = deepCopy(original);
    expect(event).toEqual(original);
    expect(Object.getPrototypeOf(event.properties)).toBe(Object.prototype);
    expect(event.properties.__proto__).not.toBe(original.properties.__proto__);
  });
});

describe.each(["__proto__", "_t"])("reserved device event field %s", key => {
  const context = { library: { name: "@jitsu/js", version: "2.0.1" }, ip: "192.0.2.1" };

  it("keeps ordinary edits without sending server-only fields", () => {
    const edited = { context: { ...context, [key]: "ignored", name: "new" } };
    expect(mapDiff({ context }, [edited])).toEqual([{ __diff: { context: { name: ["new"] } } }]);
  });

  it("keeps server metadata out of large edits", () => {
    const original = { context, items: [{ name: "x".repeat(512) }] };
    const edited = { context: { ...context, [key]: "ignored" }, items: [{ name: "y".repeat(1024) }] };
    expect(mapDiff(original, [edited])).toEqual([{ __diff: { items: [null, edited.items] } }]);
  });

  it("skips only outputs that would restore a redacted value", () => {
    const original = { context, properties: { [key]: "private" } };
    const removed = { context, properties: {} };
    const changed = { context, properties: { [key]: "redacted" } };
    const safe = { ...deepCopy(original), event: "safe" };
    expect(mapDiff(original, [removed, changed, safe])).toEqual([{ __diff: { event: ["safe"] } }]);
  });
});

it("omits the old values of removed and changed fields from device responses", () => {
  const library = { name: "@jitsu/js", version: "2.0.1" };
  const original = { context: { library, ip: "192.0.2.1", headers: { host: "example.org" } } };
  const edited = { context: { library, ip: "redacted" } };
  expect(mapDiff(original, [edited])).toEqual([
    { __diff: { context: { ip: [null, "redacted"], headers: [null, 0, 0] } } },
  ]);
});
