import type { EventContext, FullContext } from "@jitsu/protocols/functions";
import { diff, patch } from "jsondiffpatch";
import { describe, expect, it } from "vitest";
import { runFunctionChain, type ChainFunction } from "../src/lib/udf-chain";

describe("UDF event copies", () => {
  const original = JSON.parse('{"__proto__":"root","properties":{"__proto__":{"id":1},"name":"test"}}');

  async function transform(exec: ChainFunction["exec"]) {
    const { events, execLog } = await runFunctionChain(
      [{ id: "test", exec }],
      original,
      {} as EventContext,
      () => ({} as FullContext)
    );
    expect(execLog[0].error).toBeUndefined();
    return events[0];
  }

  it("preserves own __proto__ data through an identity transform", async () => {
    const event = await transform(async input => input);
    expect(diff(original, event)).toBeUndefined();
    expect(Object.getPrototypeOf(event.properties)).toBe(Object.prototype);
    expect(event.properties.__proto__).not.toBe(original.properties.__proto__);
  });

  it("propagates an intentional removal through a serialized patch", async () => {
    const event = await transform(async input => {
      delete input.properties.__proto__;
      return input;
    });
    const delta = JSON.parse(JSON.stringify(diff(original, event)));
    const result = patch(JSON.parse(JSON.stringify(original)), delta);
    expect(result).toEqual(JSON.parse('{"__proto__":"root","properties":{"name":"test"}}'));
    expect(original.properties.__proto__).toEqual({ id: 1 });
  });
});
