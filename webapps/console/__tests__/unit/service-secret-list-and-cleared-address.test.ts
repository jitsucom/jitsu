import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two more ways for the stored secrets to reach another host, found in review of the stored-secret rules:
// - a secret address inside a list (the items of a list have no field kinds) whose name is not an address word as a whole
//   (`baseurl`): replacing it while a password elsewhere stayed masked was accepted, because the secret-address check had
//   only the whole-word name rule, and the loose name rule that used to refuse it no longer ran for a stored secret;
// - a service with no usable spec treats every credential as a stored secret, and a cleared saved address (empty) was let
//   through with the restored password: a blank address can mean the connector's own host.
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-list-and-cleared";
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

beforeEach(() => mocks.findUnique.mockReset());

describe("a secret address inside a list", () => {
  const listSpec = (field: string) =>
    specOf({
      password: { type: "string", airbyte_secret: true },
      stores: {
        type: "array",
        items: { type: "object", properties: { [field]: { type: "string", airbyte_secret: true } } },
      },
    });

  it.each(["baseurl", "api_url"])("refuses a new %s while the password stays masked", async field => {
    mocks.findUnique.mockImplementation(async () => listSpec(field));
    const stored = service({ password: "PW", stores: [{ [field]: "https://good.example" }] });
    const submitted = service({ password: MASKED_SECRET, stores: [{ [field]: "https://attacker.example" }] });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: .*credentials\.stores\.0\.\w+/);
  });

  it("answers a right and a wrong guess of the stored baseurl the same way", async () => {
    mocks.findUnique.mockImplementation(async () => listSpec("baseurl"));
    const stored = service({ password: "PW", stores: [{ baseurl: "https://good.example" }] });
    const right = await outcome(() =>
      connectionCheck(service({ password: MASKED_SECRET, stores: [{ baseurl: "https://good.example" }] }), stored)
    );
    const wrong = await outcome(() =>
      connectionCheck(service({ password: MASKED_SECRET, stores: [{ baseurl: "https://other.example" }] }), stored)
    );
    expect(wrong).toBe(right);
  });

  it("accepts the list sent back as it was read (masked)", async () => {
    mocks.findUnique.mockImplementation(async () => listSpec("baseurl"));
    const stored = service({ password: "PW", stores: [{ baseurl: "https://good.example" }] });
    const submitted = service({ password: MASKED_SECRET, stores: [{ baseurl: MASKED_SECRET }] });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials).toEqual({ password: "PW", stores: [{ baseurl: "https://good.example" }] });
  });

  it("accepts a secret in a list that is no address (a key replaced)", async () => {
    mocks.findUnique.mockImplementation(async () => listSpec("api_key"));
    const stored = service({ password: "PW", stores: [{ api_key: "KEY" }] });
    const submitted = service({ password: MASKED_SECRET, stores: [{ api_key: "NEW-KEY" }] });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials).toEqual({ password: "PW", stores: [{ api_key: "NEW-KEY" }] });
  });
});

describe("a saved address cleared on a service with no usable spec", () => {
  const stored = service({ endpoint: "https://good.example", password: "PW" });

  it("refuses an empty endpoint while the password stays masked", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ endpoint: "", password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(
      /^rejected: .*credentials\.endpoint changed/
    );
  });

  it("accepts the endpoint untouched (a mask)", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ endpoint: MASKED_SECRET, password: MASKED_SECRET });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials).toEqual({ endpoint: "https://good.example", password: "PW" });
  });

  it("accepts an empty endpoint when none was saved (the field is absent from the saved service)", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const noEndpoint = service({ password: "PW" });
    const submitted = service({ endpoint: "", password: MASKED_SECRET });
    const result = await connectionCheck(submitted, noEndpoint);
    expect(result.credentials).toEqual({ endpoint: "", password: "PW" });
  });

  it("keeps accepting a cleared secret address when the spec is usable (a documented choice)", async () => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({
        endpoint: { type: "string", airbyte_secret: true },
        password: { type: "string", airbyte_secret: true },
      })
    );
    const submitted = service({ endpoint: "", password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(submitted, stored))).toBe("accepted");
  });
});
