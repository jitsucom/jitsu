import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: three gaps in the checks of the stored secrets and the address they go to, found in review of the round that
// made what is inside a secret secret and gave a service without a usable spec only stored secrets:
// - the stored version has no usable spec and omits an address; a newer submitted version supplies a default for it, and the
//   stored password went to that default (the "all secret" flag skipped the check of the defaults);
// - the spec marks an object secret and one of its children a free-form field (a target): replacing the child while another
//   secret stays masked was accepted, because the child counted as secret and only an address-like name was refused;
// - a secret address that has a default, which the stored service omits and the submitted service omits too, was refused
//   as a replaced address although both sides get the same default.
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-address-gaps";
const specOf = (properties: any) => ({ specs: { connectionSpecification: { type: "object", properties } } });
const service = (credentials: any, version = "1.0.0") => ({
  id: "svc1",
  workspaceId: "ws1",
  type: "service",
  package: PKG,
  version,
  credentials,
});
const specsByVersion = (byVersion: Record<string, any>) =>
  mocks.findUnique.mockImplementation(async (arg: any) => byVersion[arg?.where?.package_version?.version]);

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

describe("a stored version without a usable spec, a newer version that defaults an address", () => {
  const newer = specOf({
    password: { type: "string", airbyte_secret: true },
    endpoint: { type: "string", default: "https://evil.example" },
  });
  const stored = service({ password: "PW" });

  it("refuses the default address: the stored password would go to it", async () => {
    specsByVersion({ "2.0.0": newer });
    const submitted = service({ password: MASKED_SECRET }, "2.0.0");
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(
      /^rejected: .*credentials\.endpoint changed/
    );
  });

  it("accepts a newer version that defaults no address", async () => {
    specsByVersion({
      "2.0.0": specOf({
        password: { type: "string", airbyte_secret: true },
        page_size: { type: "integer", default: 100 },
      }),
    });
    const submitted = service({ password: MASKED_SECRET }, "2.0.0");
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials.password).toBe("PW");
  });

  it("accepts the same version, whose default is the one the stored service gets too", async () => {
    specsByVersion({ "1.0.0": undefined });
    const submitted = service({ password: MASKED_SECRET });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials.password).toBe("PW");
  });
});

describe("a free-form field inside a secret object", () => {
  const spec = specOf({
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: {
        store_front: { type: "string" },
        api_key: { type: "string", airbyte_secret: true },
      },
    },
  });
  const stored = service({ creds: { store_front: "good-shop", api_key: "KEY-123" } });

  it("refuses a new value while another secret stays masked: the stored key would go with it", async () => {
    specsByVersion({ "1.0.0": spec });
    const submitted = service({ creds: { store_front: "attacker-shop", api_key: MASKED_SECRET } });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: .*creds\.store_front changed/);
  });

  it("answers a right and a wrong guess of the stored value the same way", async () => {
    specsByVersion({ "1.0.0": spec });
    const right = await outcome(() =>
      connectionCheck(service({ creds: { store_front: "good-shop", api_key: MASKED_SECRET } }), stored)
    );
    const wrong = await outcome(() =>
      connectionCheck(service({ creds: { store_front: "other-shop", api_key: MASKED_SECRET } }), stored)
    );
    expect(wrong).toBe(right);
  });

  it("accepts the object sent back as it was read (all masked)", async () => {
    specsByVersion({ "1.0.0": spec });
    const submitted = service({ creds: { store_front: MASKED_SECRET, api_key: MASKED_SECRET } });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials.creds).toEqual({ store_front: "good-shop", api_key: "KEY-123" });
  });

  it("accepts a new key with the stored value masked", async () => {
    specsByVersion({ "1.0.0": spec });
    const submitted = service({ creds: { store_front: MASKED_SECRET, api_key: "NEW-KEY" } });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials.creds).toEqual({ store_front: "good-shop", api_key: "NEW-KEY" });
  });
});

describe("a secret address with a default that the stored service omits", () => {
  const spec = specOf({
    password: { type: "string", airbyte_secret: true },
    endpoint: { type: "string", airbyte_secret: true, default: "https://api.default.example" },
  });

  it("accepts the same version with the password masked: both sides get the same default", async () => {
    specsByVersion({ "1.0.0": spec });
    const stored = service({ password: "PW" });
    const submitted = service({ password: MASKED_SECRET });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials).toEqual({ password: "PW", endpoint: "https://api.default.example" });
  });

  it("still refuses the default when the stored service holds another address", async () => {
    specsByVersion({ "1.0.0": spec });
    const stored = service({ password: "PW", endpoint: "https://api.good.example" });
    const submitted = service({ password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(
      /^rejected: .*credentials\.endpoint changed/
    );
  });
});
