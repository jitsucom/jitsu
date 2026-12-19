import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two follow-ups to the check of the secrets a save keeps and the defaults added to a hidden object, found in
// review of them:
// - the merge overwrites a stored value with a supplied `""` or `null`, so a save that clears an optional secret field of a
//   secret object keeps nothing of it. It was counted as kept, and the save was refused when the host changed. Only a mask,
//   or a field the patch leaves out, keeps the stored value (an empty `{}` keeps the object, the merge goes field by
//   field). An empty value for a secret outside an object is still counted as kept, as before (a destination's empty
//   password with a new host is refused);
// - an object the caller leaves out is the stored one in a save (the merge keeps it), but a connection check has no such
//   object: there it is no different from a typed one, and a default added into it answers by what the hidden object holds.
// The sequence of `connectionCheck` is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { getConfigObjectType } from "../../lib/schema/config-objects";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-cleared-and-omitted";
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

describe("a save that clears an optional secret inside a secret object", () => {
  const spec = specOf({
    host: { type: "string" },
    key: secret,
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: { token: { type: "string" }, opt_token: { type: "string" } },
    },
  });
  const stored = service({ host: "saved.example", key: "K", creds: { token: "TOK", opt_token: "OPT" } });
  const entered = { host: "new.example", key: "NEWK" };

  it.each([
    ["an empty text", ""],
    ["null", null],
  ])("accepts a new host when an optional secret inside a secret object is cleared with %s", async (_label, empty) => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(stored, { ...entered, creds: { token: "NEW", opt_token: empty } });
    expect(merged.credentials.creds).toEqual({ token: "NEW", opt_token: empty });
  });

  it("still refuses a new host when a field of the secret object is left out: the merge keeps it", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await outcome(async () => save(stored, { ...entered, creds: { token: "NEW" } }));
    expect(result).toMatch(/^rejected: .*\(credentials\.creds\).*credentials\.host\b.* changed/);
  });

  it("still refuses a new host when the object is an empty one: the merge keeps all of the stored one", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await outcome(async () => save(stored, { ...entered, creds: {} }));
    expect(result).toMatch(/^rejected: .*\(credentials\.creds\).*credentials\.host\b.* changed/);
  });

  it("still refuses a new host when a secret is left out or masked", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const left = await outcome(async () =>
      save(stored, { host: "new.example", creds: { token: "N", opt_token: "N2" } })
    );
    expect(left).toMatch(/^rejected: .*\(credentials\.key\)/);
    const masked = await outcome(async () => save(stored, { ...entered, key: MASKED_SECRET, creds: MASKED_SECRET }));
    expect(masked).toMatch(/^rejected: .*\(credentials\.key, credentials\.creds\)/);
  });
});

describe("a secret object left out of a connection check, with a default for the object and for its address", () => {
  const spec = specOf({
    token: secret,
    creds: {
      type: "object",
      airbyte_secret: true,
      default: {},
      properties: { endpoint: { type: "string", default: "https://default.example" } },
    },
  });
  const sent = service({ token: MASKED_SECRET });

  it("answers the same whatever the hidden object holds", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const absent = await outcome(() => connectionCheck(sent, service({ creds: {}, token: "TOK" })));
    const equal = await outcome(() =>
      connectionCheck(sent, service({ creds: { endpoint: "https://default.example" }, token: "TOK" }))
    );
    const other = await outcome(() =>
      connectionCheck(sent, service({ creds: { endpoint: "https://other.example" }, token: "TOK" }))
    );
    expect(other).toMatch(/^rejected: .*credentials\.creds\.endpoint changed/);
    expect(absent).toBe(other);
    expect(equal).toBe(other);
  });

  it("still accepts the object as the read returned it (one mask)", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await connectionCheck(
      service({ creds: MASKED_SECRET, token: MASKED_SECRET }),
      service({ creds: {}, token: "TOK" })
    );
    expect(result.credentials.creds).toEqual({ endpoint: "https://default.example" });
  });

  it("still accepts a save that leaves the object out: the merge keeps the stored one", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(service({ creds: {}, token: "TOK" }), { token: MASKED_SECRET });
    expect(merged.credentials.creds).toEqual({ endpoint: "https://default.example" });
  });

  it("accepts it when the stored service has no such object at all (nothing is hidden)", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await connectionCheck(sent, service({ token: "TOK" }));
    expect(result.credentials.creds).toEqual({ endpoint: "https://default.example" });
  });
});
