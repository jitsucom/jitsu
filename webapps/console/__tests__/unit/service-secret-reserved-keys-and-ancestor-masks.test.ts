import { deepMerge } from "juava";
import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two more gaps of the checks of a save and of the defaults added to a hidden object, found in review of them:
// - `deepMerge` never merges the keys `__proto__`, `constructor` and `prototype`, so a stored value under one of them survives
//   a patch that clears it. The check counted it as replaced, and a save with a new host kept it next to the new host. The
//   check follows the merge: a value supplied for such a key keeps the stored one;
// - a secret object that sits below a mask (the caller sent a group as one mask, and the spec now masks only an object
//   inside it) is restored from the stored service, but the check saw the inner object as left out and refused a default
//   that both sides get. A mask at any object above counts.
// The sequence of `connectionCheck` is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { getConfigObjectType } from "../../lib/schema/config-objects";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-reserved-and-ancestor";
const specOf = (properties: any) => ({ specs: { connectionSpecification: { type: "object", properties } } });
const service = (credentials: any) => ({
  id: "svc1",
  workspaceId: "ws1",
  type: "service",
  package: PKG,
  version: "1.0.0",
  credentials,
});
async function connectionCheck(submitted: any, stored: any) {
  const unmasked = unmaskSecretsFromOriginal(
    submitted,
    stored,
    stored,
    await serviceUnmaskOptions("service", stored, submitted)
  );
  return applyServiceSpecDefaults("service", unmasked, stored, submitted);
}
const outcome = async (run: () => Promise<any>) => {
  try {
    await run();
    return "accepted";
  } catch (e: any) {
    return `rejected: ${e.message}`;
  }
};
const RESERVED = ["__proto__", "constructor", "prototype"];

beforeEach(() => mocks.findUnique.mockReset());

describe("the keys that the merge does not merge", () => {
  it("are the ones this check knows (the merge keeps the stored value whatever the patch holds)", () => {
    for (const key of RESERVED) {
      for (const sent of ["", null, "new", { a: 1 }]) {
        const stored = JSON.parse(`{"${key}":"KEPT"}`);
        const patch = JSON.parse(JSON.stringify({ [key]: sent }));
        expect(Object.hasOwn(patch, key)).toBe(true);
        const merged = deepMerge(structuredClone(stored), patch);
        expect(Object.hasOwn(merged, key) ? merged[key] : "(none)").toBe("KEPT");
      }
    }
  });
});

describe("a save that clears a field a secret object keeps through the merge", () => {
  const spec = specOf({
    host: { type: "string" },
    creds: { type: "object", airbyte_secret: true, properties: { token: { type: "string" } } },
  });
  const storedWith = (key: string) =>
    service({ host: "saved.example", creds: JSON.parse(`{"token":"TOK","${key}":"KEPT"}`) });
  const patchWith = (key: string, cleared: string) =>
    JSON.parse(`{"host":"new.example","creds":{"token":"NEW","${key}":${cleared}}}`);
  const save = (stored: any, credentials: any) =>
    getConfigObjectType("service").merge(structuredClone(stored) as any, { credentials } as any); // merge writes into the object it is given

  it.each(RESERVED.flatMap(key => [`""`, "null"].map(cleared => [key, cleared])))(
    "refuses a new host when %s is cleared with %s: the stored value stays in the object",
    async (key, cleared) => {
      mocks.findUnique.mockImplementation(async () => spec);
      const result = await outcome(async () => save(storedWith(key), patchWith(key, cleared)));
      expect(result).toMatch(/^rejected: .*\(credentials\.creds\)/);
    }
  );

  it.each([`""`, "null"])("still accepts a new host when an ordinary field is cleared with %s", async cleared => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(storedWith("other_field"), patchWith("other_field", cleared));
    expect(merged.credentials.creds.other_field).toBe(JSON.parse(cleared));
  });
});

describe("a group sent as one mask, below which the spec masks an object", () => {
  const nested = {
    type: "object",
    airbyte_secret: true,
    properties: { endpoint: { type: "string", default: "https://default.example" }, retries: { type: "integer" } },
  };
  const token = { type: "string", airbyte_secret: true };
  const groupOf = (secretGroup: boolean) =>
    specOf({
      token,
      group: {
        type: "object",
        ...(secretGroup ? { airbyte_secret: true } : {}),
        properties: { nested, label: { type: "string" } },
      },
    });
  const stored = service({ group: { nested: { retries: 1 }, label: "x" }, token: "TOK" });
  const sent = service({ group: MASKED_SECRET, token: MASKED_SECRET });
  const restored = { group: { nested: { retries: 1, endpoint: "https://default.example" }, label: "x" }, token: "TOK" };

  it("is accepted whichever level the spec masks", async () => {
    mocks.findUnique.mockImplementation(async () => groupOf(false));
    expect((await connectionCheck(sent, stored)).credentials).toEqual(restored);
    mocks.findUnique.mockImplementation(async () => groupOf(true));
    expect((await connectionCheck(sent, stored)).credentials).toEqual(restored);
  });

  it("is refused when the caller types the group", async () => {
    mocks.findUnique.mockImplementation(async () => groupOf(false));
    const typed = service({ group: { nested: { retries: 1 }, label: "x" }, token: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(typed, stored))).toMatch(
      /^rejected: .*credentials\.group\.nested\.endpoint changed/
    );
  });
});
