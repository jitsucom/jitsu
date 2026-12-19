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

  it("applies an addition as an enumerable field", () => {
    const left = Object.defineProperty({}, "label", { value: "old", configurable: true });
    patch(left, { label: {} });
    expect(Object.keys(left)).toEqual([]);
    const right = { label: "new" };
    expect(patch(left, diff(left, right))).toEqual(right);
  });

  it.each(["__proto__", "_t"])("ignores %s without sending server metadata to the browser", key => {
    const server = { context: { ip: "192.0.2.1", headers: { host: "example.org" } } };
    const context: Record<string, unknown> = { ...server.context };
    Object.defineProperty(context, key, { value: "ignored", enumerable: true });
    expect(diff(server, { context })).toBeUndefined();

    context.name = "new";
    const delta = diff(server, { context });
    expect(delta).toEqual({ context: { name: ["new"] } });
    const browser = { context: { locale: "en" } };
    expect(patch(browser, JSON.parse(JSON.stringify(delta)) as Delta)).toEqual({
      context: { locale: "en", name: "new" },
    });
  });
});
