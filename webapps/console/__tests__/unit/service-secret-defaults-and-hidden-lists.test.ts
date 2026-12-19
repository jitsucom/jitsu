import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: five ways for the stored secrets to reach another address, or to be guessed at, found in review of the check
// defaults and the hidden lists:
// - the save (merge) added the spec defaults after its target check, so a replaced list whose row left out its saved host
//   got the default host next to the kept token;
// - a spec with a field schema that is not an object has no secret positions the check can use: it must be treated as no
//   spec (a blank address for a saved one is refused), not as a spec that masks every credential;
// - a list whose entries a spec marks secret is as hidden as a secret list: a plaintext list was accepted when equal to the
//   stored one and refused when not;
// - an omitted secret address was accepted when the saved one equalled the spec default, and refused otherwise.
// The sequence of `connectionCheck` is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { getConfigObjectType } from "../../lib/schema/config-objects";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-defaults-and-hidden-lists";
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
  return applyServiceSpecDefaults("service", unmasked, stored);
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

describe("a save whose defaults fill in an address the patch left out", () => {
  const spec = specOf({
    token: secret,
    servers: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, host: { type: "string", default: "https://default.example" } },
      },
    },
  });
  const stored = service({ token: "TOK", servers: [{ name: "a", host: "https://saved.example" }] });

  it("refuses a replaced list whose row omits its saved host: the kept token would go to the default host", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await outcome(async () => save(stored, { token: MASKED_SECRET, servers: [{ name: "a" }] }));
    expect(result).toMatch(/^rejected: .*credentials\.servers\.0\.host changed/);
  });

  it("accepts the list with its saved host", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(stored, {
      token: MASKED_SECRET,
      servers: [{ name: "b", host: "https://saved.example" }],
    });
    expect(merged.credentials).toEqual({ token: "TOK", servers: [{ name: "b", host: "https://saved.example" }] });
  });

  it("accepts a row whose host the stored service leaves to the default too", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const noHost = service({ token: "TOK", servers: [{ name: "a" }] });
    const merged = await save(noHost, { token: MASKED_SECRET, servers: [{ name: "b" }] });
    expect(merged.credentials.servers).toEqual([{ name: "b", host: "https://default.example" }]);
  });

  it("does not look at a save that keeps no secret", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const merged = await save(stored, { token: "NEW", servers: [{ name: "a" }] });
    expect(merged.credentials.servers).toEqual([{ name: "a" }]);
  });
});

describe("a spec that has a field schema which is not an object", () => {
  const properties = { endpoint: { type: "string" }, password: secret, other: null };
  const stored = service({ endpoint: "saved.example", password: "PW" });

  it("refuses a blank address for a saved one, as it does with no spec at all", async () => {
    mocks.findUnique.mockImplementation(async () => specOf(properties));
    const sent = service({ endpoint: "", password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(sent, stored))).toMatch(/^rejected: .*credentials\.endpoint changed/);
    mocks.findUnique.mockImplementation(async () => undefined);
    expect(await outcome(() => connectionCheck(sent, stored))).toMatch(/^rejected: .*credentials\.endpoint changed/);
  });

  it("refuses a new address", async () => {
    mocks.findUnique.mockImplementation(async () => specOf(properties));
    const sent = service({ endpoint: "other.example", password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(sent, stored))).toMatch(/^rejected: /);
  });

  it("accepts what the read returned (every credential masked)", async () => {
    mocks.findUnique.mockImplementation(async () => specOf(properties));
    const sent = service({ endpoint: MASKED_SECRET, password: MASKED_SECRET });
    const result = await connectionCheck(sent, stored);
    expect(result.credentials).toEqual({ endpoint: "saved.example", password: "PW" });
  });
});

describe("a plaintext list whose entries the spec marks secret", () => {
  const spec = specOf({ hosts: { type: "array", items: secret }, password: secret });
  const stored = service({ hosts: ["a.example", "b.example"], password: "PW" });

  it("answers the same for the stored list and for another one", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const same = await outcome(() =>
      connectionCheck(service({ hosts: ["a.example", "b.example"], password: MASKED_SECRET }), stored)
    );
    const other = await outcome(() =>
      connectionCheck(service({ hosts: ["x.example"], password: MASKED_SECRET }), stored)
    );
    expect(other).toMatch(/^rejected: .*credentials\.hosts changed/);
    expect(same).toBe(other);
  });

  it("accepts the list as the read returned it (every entry masked)", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await connectionCheck(
      service({ hosts: [MASKED_SECRET, MASKED_SECRET], password: MASKED_SECRET }),
      stored
    );
    expect(result.credentials).toEqual({ hosts: ["a.example", "b.example"], password: "PW" });
  });

  it("still compares a list whose entries are not secret", async () => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({ hosts: { type: "array", items: { type: "string" } }, password: secret })
    );
    const same = await outcome(() =>
      connectionCheck(service({ hosts: ["a.example", "b.example"], password: MASKED_SECRET }), stored)
    );
    expect(same).toBe("accepted");
  });
});

describe("an omitted secret address that the spec has a default for", () => {
  const spec = specOf({
    endpoint: { ...secret, default: "https://default.example" },
    token: secret,
  });

  it("answers the same whether the saved address equals the default or not", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const sent = service({ token: MASKED_SECRET });
    const equal = await outcome(() =>
      connectionCheck(sent, service({ endpoint: "https://default.example", token: "TOK" }))
    );
    const other = await outcome(() =>
      connectionCheck(sent, service({ endpoint: "https://other.example", token: "TOK" }))
    );
    expect(other).toMatch(/^rejected: .*credentials\.endpoint changed/);
    expect(equal).toBe(other);
  });

  it("accepts it when the stored service saved no address and gets the same default", async () => {
    mocks.findUnique.mockImplementation(async () => spec);
    const result = await connectionCheck(service({ token: MASKED_SECRET }), service({ token: "TOK" }));
    expect(result.credentials).toEqual({ token: "TOK", endpoint: "https://default.example" });
  });
});
