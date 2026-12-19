import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: with no usable spec the read masks the entries of a list of targets, and an empty list has none: it is read as
// `[]`, so its length is public. Sending the read response back (an empty list and a masked password) was refused as a
// changed list. An empty saved list is compared as before; a saved list that holds entries still is not (see the plain list
// test).
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-address-endings";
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

describe("an empty saved list of targets on a service with no usable spec", () => {
  const stored = service({ hosts: [], password: "PW" });

  it("accepts the read response sent back (the list as [] and the password masked)", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const result = await connectionCheck(service({ hosts: [], password: MASKED_SECRET }), stored);
    expect(result.credentials).toEqual({ hosts: [], password: "PW" });
  });

  it("refuses a list with an entry typed in: the stored password must not go to it", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ hosts: ["attacker.example"], password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: .*credentials\.hosts changed/);
  });

  it("refuses a masked entry added to the empty list", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ hosts: [MASKED_SECRET], password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: /);
  });
});

describe("an empty list inside a secret object that a usable spec marks secret", () => {
  // the read replaces the whole object by one mask, so it hides whether the list inside is empty
  const specWithSecretObject = specOf({
    password: { type: "string", airbyte_secret: true },
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: { hosts: { type: "array", items: { type: "string" } } },
    },
  });
  const sent = service({ creds: { hosts: [] }, password: MASKED_SECRET });

  it("answers the same whether the hidden list is empty or holds entries", async () => {
    mocks.findUnique.mockImplementation(async () => specWithSecretObject);
    const empty = await outcome(() => connectionCheck(sent, service({ creds: { hosts: [] }, password: "PW" })));
    const entries = await outcome(() =>
      connectionCheck(sent, service({ creds: { hosts: ["good.example"] }, password: "PW" }))
    );
    expect(entries).toMatch(/^rejected: .*credentials\.creds\.hosts changed/);
    expect(empty).toBe(entries);
  });

  it("accepts the object sent back as it was read (one mask)", async () => {
    mocks.findUnique.mockImplementation(async () => specWithSecretObject);
    const stored = service({ creds: { hosts: ["good.example"] }, password: "PW" });
    const result = await connectionCheck(service({ creds: MASKED_SECRET, password: MASKED_SECRET }), stored);
    expect(result.credentials).toEqual({ creds: { hosts: ["good.example"] }, password: "PW" });
  });
});
