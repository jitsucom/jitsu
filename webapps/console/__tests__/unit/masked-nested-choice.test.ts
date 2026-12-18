import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import { MASKED_SECRET } from "../../lib/schema/destinations";
import { validateKeepingMasks } from "../../lib/schema/masked-errors";

// JITSU-284: a choice nested in an option of another choice, both with a masked discriminator. Ajv reports the nested one
// first, and it can have no option that fits while the outer one is satisfied by another option (the visible values fit
// that one). The error of the nested choice was kept, so Save and Test blocked a valid configuration.

const schema = {
  type: "object",
  oneOf: [
    {
      properties: {
        mode: { const: "a" },
        sub: {
          type: "object",
          oneOf: [
            { properties: { kind: { const: "x" }, port: { type: "integer", maximum: 10 } } },
            { properties: { kind: { const: "y" }, port: { type: "integer", maximum: 20 } } },
          ],
        },
      },
    },
    {
      properties: {
        mode: { const: "b" },
        sub: { type: "object", properties: { port: { type: "integer", minimum: 100 } } },
      },
    },
  ],
};
const validator = () => new Ajv({ allErrors: true, strictSchema: false, useDefaults: true }).compile(schema);
const kept = (credentials: any) =>
  validateKeepingMasks(validator(), credentials).map((e: any) => `${e.instancePath} ${e.keyword}`);

describe("a choice nested in an option of a masked choice", () => {
  it("does not block a value that fits another option of the outer choice", () => {
    expect(kept({ mode: MASKED_SECRET, sub: { kind: MASKED_SECRET, port: 150 } })).toEqual([]);
  });

  it("does not block it when only the outer discriminator is masked", () => {
    expect(kept({ mode: MASKED_SECRET, sub: { port: 150 } })).toEqual([]);
  });

  it("still reports a typed port that fits no option of either choice", () => {
    const errors = kept({ mode: MASKED_SECRET, sub: { kind: MASKED_SECRET, port: 50 } });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every(e => e.startsWith("/sub/port"))).toBe(true);
  });

  it("still reports a port that fits only a nested option when the outer choice is not masked", () => {
    expect(kept({ mode: "a", sub: { kind: MASKED_SECRET, port: 150 } }).length).toBeGreaterThan(0);
  });
});
