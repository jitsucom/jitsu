import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two more gaps of the check after the spec defaults, found in review of it:
// - a patch that updates one field of a secret object and leaves out another one keeps the left-out one (the merge keeps it),
//   but it counted as "the object was replaced", so no secret was kept and the target check did not run: a row that left out
//   its host got the default host (or a new host was typed) while the kept token went with it;
// - an unchanged secret object that comes back as a mask and has no value for an address the spec has a default for was
//   refused: the default is added to the stored object as well. Only an object the caller typed is refused (it tells by the
//   answer whether the hidden object holds the field).
// The sequence of `connectionCheck` is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { getConfigObjectType } from "../../lib/schema/config-objects";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-partial-and-restored";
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
const save = (stored: any, credentials: any) =>
  getConfigObjectType("service").merge(structuredClone(stored) as any, { credentials } as any); // merge writes into the object it is given
const outcome = async (run: () => Promise<any>) => {
  try {
    await run();
    return "accepted";
  } catch (e: any) {
    return `rejected: ${e.message}`;
  }
};
const secret = { type: "string", airbyte_secret: true };

beforeEach(() => mocks.findUnique.mockReset());

describe("a patch that updates one field of a secret object", () => {
  const spec = specOf({
    opt: secret,
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: { token: { type: "string" }, retries: { type: "integer" } },
    },
    servers: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, host: { type: "string", default: "https://default.example" } },
      },
    },
  });
  const stored = service({
    opt: null,
    creds: { token: "TOK", retries: 1 },
    servers: [{ name: "a", host: "https://saved.example" }],
  });

  it("refuses a row that leaves out its host: the kept token would go to the default host", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await outcome(async () =>
      save(stored, { opt: MASKED_SECRET, creds: { retries: 2 }, servers: [{ name: "a" }] })
    );
    expect(result).toMatch(/^rejected: .*credentials\.servers\.0\.host changed/);
  });

  it("refuses a new host typed with it", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await outcome(async () =>
      save(stored, {
        opt: MASKED_SECRET,
        creds: { retries: 2 },
        servers: [{ name: "a", host: "https://evil.example" }],
      })
    );
    expect(result).toMatch(/^rejected: .*credentials\.servers\.0\.host changed/);
  });

  it("accepts the same update with the saved host", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(stored, {
      opt: MASKED_SECRET,
      creds: { retries: 2 },
      servers: [{ name: "a", host: "https://saved.example" }],
    });
    expect(merged.credentials.creds).toEqual({ token: "TOK", retries: 2 });
  });

  it("accepts a new host when the whole object is entered again", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(stored, {
      opt: MASKED_SECRET,
      creds: { token: "NEW", retries: 2 },
      servers: [{ name: "a", host: "https://new.example" }],
    });
    expect(merged.credentials.servers).toEqual([{ name: "a", host: "https://new.example" }]);
  });
});

describe("a secret object that comes back as a mask and has no value for an address with a default", () => {
  const spec = specOf({
    token: secret,
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: { retries: { type: "integer" }, endpoint: { type: "string", default: "https://default.example" } },
    },
  });
  const stored = service({ creds: { retries: 1 }, token: "TOK" });

  it("is accepted by the connection check: the default is the stored object's as well", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await connectionCheck(service({ creds: MASKED_SECRET, token: MASKED_SECRET }), stored);
    expect(result.credentials).toEqual({
      creds: { retries: 1, endpoint: "https://default.example" },
      token: "TOK",
    });
  });

  it("is accepted by a save, with the object masked or left out", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const masked = await save(stored, { creds: MASKED_SECRET, token: MASKED_SECRET });
    expect(masked.credentials.creds).toEqual({ retries: 1, endpoint: "https://default.example" });
    const left = await save(stored, { token: MASKED_SECRET });
    expect(left.credentials.creds).toEqual({ retries: 1, endpoint: "https://default.example" });
  });

  it("is refused when the caller types the object, even the same one", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const typed = await outcome(() =>
      connectionCheck(service({ creds: { retries: 1 }, token: MASKED_SECRET }), stored)
    );
    const empty = await outcome(() => connectionCheck(service({ creds: {}, token: MASKED_SECRET }), stored));
    expect(typed).toMatch(/^rejected: .*credentials\.creds\.endpoint changed/);
    expect(empty).toBe(typed);
  });
});
