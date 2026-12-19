import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two follow-ups to the check of the spec defaults, found in review of it:
// - the save checked the target again after the defaults on every masked save, so an edit that keeps no secret (the token is
//   entered again, the optional secret that is masked is empty in the stored service) was refused when the host changed. The
//   second check is for a save that keeps a stored secret, the same as the first one;
// - inside a secret object the read masks the whole object, so whether a field of it is saved is as hidden as its value: an
//   omitted address and a saved one that equals the spec default answered differently. They get the same answer.
// The sequence of `connectionCheck` is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { getConfigObjectType } from "../../lib/schema/config-objects";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-kept-and-hidden-defaults";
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
  return applyServiceSpecDefaults("service", unmasked, stored, submitted); // as the callers do: with the masks the caller sent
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

describe("a save that keeps no stored secret", () => {
  const spec = specOf({ host: { type: "string" }, token: secret, optional_secret: secret });

  it.each([
    ["null", null],
    ["an empty text", ""],
  ])("accepts a new host when the optional secret that stays masked is %s", async (_label, empty) => {
    mocks.findUnique.mockImplementation(async () => spec);
    const stored = service({ host: "saved.example", token: "TOK", optional_secret: empty });
    const merged = await save(stored, { host: "new.example", token: "NEWTOK", optional_secret: MASKED_SECRET });
    expect(merged.credentials).toEqual({ host: "new.example", token: "NEWTOK", optional_secret: empty });
  });

  it("still refuses a new host when a stored secret stays masked", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const stored = service({ host: "saved.example", token: "TOK", optional_secret: null });
    const result = await outcome(async () =>
      save(stored, { host: "new.example", token: MASKED_SECRET, optional_secret: MASKED_SECRET })
    );
    expect(result).toMatch(/^rejected: .*\(credentials\.token\).*credentials\.host changed/);
  });

  it("still refuses a default that moves the address while a stored secret stays masked", async () => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({
        token: secret,
        servers: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, host: { type: "string", default: "https://default.example" } },
          },
        },
      })
    );
    const stored = service({ token: "TOK", servers: [{ name: "a", host: "https://saved.example" }] });
    const result = await outcome(async () => save(stored, { token: MASKED_SECRET, servers: [{ name: "a" }] }));
    expect(result).toMatch(/^rejected: .*credentials\.servers\.0\.host changed/);
  });
});

describe("an omitted address inside a secret object that the spec has a default for", () => {
  const spec = specOf({
    token: secret,
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: { endpoint: { type: "string", default: "https://default.example" } },
    },
  });
  const sent = service({ creds: {}, token: MASKED_SECRET });

  it("answers the same whatever the hidden object holds", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const omitted = await outcome(() => connectionCheck(sent, service({ creds: {}, token: "TOK" })));
    const equal = await outcome(() =>
      connectionCheck(sent, service({ creds: { endpoint: "https://default.example" }, token: "TOK" }))
    );
    const other = await outcome(() =>
      connectionCheck(sent, service({ creds: { endpoint: "https://other.example" }, token: "TOK" }))
    );
    expect(other).toMatch(/^rejected: .*credentials\.creds\.endpoint changed/);
    expect(omitted).toBe(other);
    expect(equal).toBe(other);
  });

  it("accepts the object as the read returned it (one mask)", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const stored = service({ creds: { endpoint: "https://other.example" }, token: "TOK" });
    const result = await connectionCheck(service({ creds: MASKED_SECRET, token: MASKED_SECRET }), stored);
    expect(result.credentials).toEqual({ creds: { endpoint: "https://other.example" }, token: "TOK" });
  });

  it("still accepts an omitted secret address outside a secret object", async () => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({ endpoint: { ...secret, default: "https://default.example" }, token: secret })
    );
    const result = await connectionCheck(service({ token: MASKED_SECRET }), service({ token: "TOK" }));
    expect(result.credentials).toEqual({ token: "TOK", endpoint: "https://default.example" });
  });
});
