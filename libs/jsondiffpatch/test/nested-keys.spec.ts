import { create, diff, patch, type Delta } from "../src/index.js";

describe("nested object keys", () => {
  it("ignores a parsed __proto__ key while applying sibling changes", () => {
    const target = { event: { name: "old" } };
    const delta = JSON.parse('{"event":{"__proto__":[{"extra":true}],"name":["old","new"]}}') as Delta;
    expect(patch(target, delta)).toBe(target);
    expect(target.event).toEqual({ name: "new" });
    expect(Object.getPrototypeOf(target.event)).toBe(Object.prototype);
  });

  it("treats an empty or fully filtered delta as a no-op", () => {
    const target = { name: "same" };
    expect(patch(target, {})).toBe(target);
    expect(patch(target, JSON.parse('{"__proto__":{"extra":[true]}}') as Delta)).toBe(target);
    expect(target).toEqual({ name: "same" });
  });

  it("does not descend into inherited constructor.prototype or other inherited objects", () => {
    const inherited = { constructor: { prototype: { id: 1 } }, traits: { id: 1 } };
    const target = Object.create(inherited) as Record<string, unknown>;
    const update: Delta = { id: [1, 2] };
    patch(target, { constructor: { prototype: update }, traits: update });
    expect(inherited.constructor.prototype.id).toBe(1);
    expect(inherited.traits.id).toBe(1);
    expect(Object.keys(target)).toEqual([]);
  });

  it.each(["ready", "done"])("shadows a read-only inherited default with an own %s value", status => {
    const defaults = Object.freeze({ status: "ready" });
    const target = Object.create(defaults) as Record<string, unknown>;
    patch(target, diff(target, { status }));
    expect(Object.getOwnPropertyDescriptor(target, "status")).toEqual({
      value: status,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(Object.getPrototypeOf(target)).toBe(defaults);
  });

  it("adds an own field without invoking an inherited setter", () => {
    const setter = jest.fn();
    const target = Object.create(Object.defineProperty({}, "status", { set: setter })) as Record<string, unknown>;
    patch(target, { status: ["ready"] });
    expect(setter).not.toHaveBeenCalled();
    expect(Object.keys(target)).toEqual(["status"]);
    expect(target.status).toBe("ready");
  });

  it("applies only own delta entries", () => {
    const delta = Object.create({ _t: "a", inherited: [true] }) as Record<string, Delta>;
    delta.name = ["new"];
    expect(create().patch({}, delta)).toEqual({ name: "new" });
  });

  it("keeps non-object targets intact when a nested delta cannot be applied", () => {
    const target = { missing: null, count: 3 };
    patch(target, { missing: { id: [1] }, count: { id: [1] } });
    expect(target).toEqual({ missing: null, count: 3 });
  });

  it("round-trips own constructor and prototype fields in JSON events", () => {
    const left = { constructor: { prototype: "old" } };
    const right = { constructor: { prototype: "new" } };
    expect(patch(left, diff(left, right))).toEqual(right);
    expect(patch({}, diff({}, right))).toEqual(right);
    expect(patch(right, diff(right, {}))).toEqual({});
  });

  it("emits an addition when a hidden field becomes enumerable", () => {
    const left = Object.defineProperty({}, "label", { value: undefined });
    expect(diff(left, { label: "new" })).toEqual({ label: ["new"] });
  });

  it("preserves removals of own __proto__ fields across the JSON boundary", () => {
    const left = JSON.parse('{"properties":{"__proto__":"old","id":1}}') as unknown;
    const right = { properties: { id: 1 } };
    const delta = diff(left, right);
    expect(delta).toBeDefined();
    const result = patch(left, JSON.parse(JSON.stringify(delta)) as Delta);
    expect(result).toEqual(right);
  });

  it("replaces changed __proto__ data without assigning it to the delta prototype", () => {
    const left = JSON.parse('{"__proto__":1,"id":1}') as unknown;
    const right = JSON.parse('{"__proto__":2,"id":2}') as unknown;
    const delta = diff(left, right);
    expect(delta).toEqual([left, right]);
    expect(patch(left, delta)).toEqual(right);
  });

  it("round-trips an event field named _t alongside unchanged __proto__ data", () => {
    const left = JSON.parse('{"properties":{"__proto__":"keep","_t":1}}') as unknown;
    const right = JSON.parse('{"properties":{"__proto__":"keep","_t":2}}') as unknown;
    const delta = JSON.parse(JSON.stringify(diff(left, right))) as Delta;
    expect(patch(left, delta)).toEqual(right);
  });

  it("keeps filtered fields out of replacement data", () => {
    const instance = create({ propertyFilter: name => name !== "hidden" });
    const left = JSON.parse('{"__proto__":1,"hidden":"old","id":1}') as unknown;
    const right = JSON.parse('{"__proto__":2,"hidden":"new","id":2}') as unknown;
    expect(instance.diff(left, right)).toEqual({ id: [1, 2] });
  });
});
