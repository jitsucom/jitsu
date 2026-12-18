import * as jsondiffpatch from "../src/index.js";
import type { Delta } from "../src/types.js";

// A crafted delta applied by jsondiffpatch must never be able to modify
// Object.prototype or any other built-in prototype, regardless of the
// property names used as delta keys.

// Unique sentinels so tests cannot mask each other's failures.
const POLLUTED = "POLLUTED";

// After each test remove any accidental prototype pollution so a passing
// test cannot hide a failure in a later one.
afterEach(() => {
  delete (Object.prototype as Record<string, unknown>).pp1;
  delete (Object.prototype as Record<string, unknown>).pp2;
});

describe("Prototype pollution", () => {
  it("does not pollute Object.prototype via constructor.prototype keys in the delta", () => {
    // The delta walks left.constructor.prototype into Object.prototype.
    const delta = {
      constructor: {
        prototype: {
          pp1: [POLLUTED],
        },
      },
    } as unknown as Delta;
    jsondiffpatch.patch({ target: "target" }, delta);
    expect(({} as Record<string, unknown>).pp1).toBeUndefined();
  });

  it("does not pollute Object.prototype via a __proto__ key in the delta", () => {
    // A __proto__ key that arrives as an own property (e.g. via JSON.parse).
    const delta = JSON.parse(`{"__proto__":{"pp2":["${POLLUTED}"]}}`) as unknown as Delta;
    jsondiffpatch.patch({ target: "target" }, delta);
    expect(({} as Record<string, unknown>).pp2).toBeUndefined();
  });

  it("still patches objects with a legitimate own constructor property", () => {
    const delta = jsondiffpatch.diff({ constructor: "original" }, { constructor: "updated" });
    const result = jsondiffpatch.patch({ constructor: "original" }, delta) as Record<string, unknown>;
    expect(result.constructor).toBe("updated");
  });
});
