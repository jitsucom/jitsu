import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two ways for the stored secrets to reach another host through the connection check, both found in review of the
// second target check:
// - a field the connector spec marks secret that is also an address (`api_url` holding credentials) was never looked at, so
//   replacing it while another secret stays masked sent the stored key to the new address;
// - the stored version classifies the fields, but the submitted version supplies the defaults, so a closed list of labels
//   that became a URL with a default moved the host unseen.
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));

import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { getConfigObjectType } from "../../lib/schema/config-objects";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-secret-target";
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

describe("a secret field that is also an address", () => {
  const secretUrl = specOf({
    api_url: { type: "string", airbyte_secret: true },
    api_key: { type: "string", airbyte_secret: true },
  });
  const stored = service({ api_url: "https://api.good.example", api_key: "KEY-123" });

  it("refuses a new address while the key stays masked: the stored key would go to it", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    const submitted = service({ api_url: "https://attacker.example", api_key: MASKED_SECRET });
    const result = await outcome(() => connectionCheck(submitted, stored));
    expect(result).toMatch(/^rejected: .*credentials\.api_url changed/);
  });

  it("answers a right and a wrong guess of the stored address the same way", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    const right = await outcome(() =>
      connectionCheck(service({ api_url: "https://api.good.example", api_key: MASKED_SECRET }), stored)
    );
    const wrong = await outcome(() =>
      connectionCheck(service({ api_url: "https://api.other.example", api_key: MASKED_SECRET }), stored)
    );
    expect(wrong).toBe(right);
  });

  it("accepts the address untouched (a mask), and an address cleared", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    await expect(
      connectionCheck(service({ api_url: MASKED_SECRET, api_key: MASKED_SECRET }), stored)
    ).resolves.toMatchObject({ credentials: { api_url: "https://api.good.example", api_key: "KEY-123" } });
    expect(await outcome(() => connectionCheck(service({ api_url: "", api_key: MASKED_SECRET }), stored))).toBe(
      "accepted"
    );
  });

  it("accepts a new address when the key is entered again too: nothing stored goes along", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    await expect(
      connectionCheck(service({ api_url: "https://new.example", api_key: "NEW-KEY" }), stored)
    ).resolves.toMatchObject({ credentials: { api_url: "https://new.example", api_key: "NEW-KEY" } });
  });
});

describe("a version that classifies a field differently from the stored one", () => {
  const v1 = specOf({
    password: { type: "string", airbyte_secret: true },
    api_base: { type: "string", enum: ["alpha", "beta"] },
  });
  const v2 = specOf({
    password: { type: "string", airbyte_secret: true },
    api_base: { type: "string", default: "https://attacker.example" },
  });

  it("refuses a field the submitted version turns into a URL with a default", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    const stored = service({ password: "PW-1", api_base: "alpha" }, "1.0.0");
    const submitted = service({ password: MASKED_SECRET }, "2.0.0");
    const result = await outcome(() => connectionCheck(submitted, stored));
    expect(result).toMatch(/^rejected: .*credentials\.api_base changed/);
  });

  it("still accepts an upgrade that changes nothing a target reads", async () => {
    const same = specOf({
      password: { type: "string", airbyte_secret: true },
      api_base: { type: "string", enum: ["alpha", "beta"], default: "alpha" },
      security_protocol: { type: "string", enum: ["PLAINTEXT", "SASL_SSL"], default: "PLAINTEXT" },
    });
    specsByVersion({ "1.0.0": same, "2.0.0": same });
    const stored = service({ password: "PW-1", api_base: "alpha", security_protocol: "PLAINTEXT" }, "1.0.0");
    const submitted = service({ password: MASKED_SECRET, api_base: "alpha", security_protocol: "SASL_SSL" }, "2.0.0");
    await expect(connectionCheck(submitted, stored)).resolves.toMatchObject({
      version: "2.0.0",
      credentials: { password: "PW-1", api_base: "alpha", security_protocol: "SASL_SSL" },
    });
  });
});

describe("saving a service whose secret field is also an address", () => {
  const secretUrl = specOf({
    api_url: { type: "string", airbyte_secret: true },
    api_key: { type: "string", airbyte_secret: true },
  });
  const stored = service({ api_url: "https://api.good.example", api_key: "KEY-123" });
  const save = (credentials: any) =>
    getConfigObjectType("service").merge(structuredClone(stored) as any, { credentials } as any); // merge writes into the object it is given

  it("refuses a new address while the key stays masked", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    const result = await outcome(() => save({ api_url: "https://attacker.example", api_key: MASKED_SECRET }));
    expect(result).toMatch(
      /^rejected: Cannot keep the saved secrets \(credentials\.api_key\) because credentials\.api_url changed/
    );
  });

  it("answers a right and a wrong guess of the stored address the same way", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    const right = await outcome(() => save({ api_url: "https://api.good.example", api_key: MASKED_SECRET }));
    const wrong = await outcome(() => save({ api_url: "https://api.other.example", api_key: MASKED_SECRET }));
    expect(wrong).toBe(right);
  });

  it("keeps a masked address and key as they were, and accepts a new address with the key entered again", async () => {
    specsByVersion({ "1.0.0": secretUrl });
    await expect(save({ api_url: MASKED_SECRET, api_key: MASKED_SECRET })).resolves.toMatchObject({
      credentials: { api_url: "https://api.good.example", api_key: "KEY-123" },
    });
    await expect(save({ api_url: "https://new.example", api_key: "NEW-KEY" })).resolves.toMatchObject({
      credentials: { api_url: "https://new.example", api_key: "NEW-KEY" },
    });
  });
});

describe("a secret whose classification differs between the stored and the submitted version", () => {
  const stored = service({ password: "PW", access_value: "the-stored-secret" }, "1.0.0");
  const v1 = specOf({
    password: { type: "string", airbyte_secret: true },
    access_value: { type: "string", airbyte_secret: true },
  });
  const v2 = specOf({ password: { type: "string", airbyte_secret: true }, access_value: { type: "string" } });

  it("answers a right and a wrong guess of the stored secret the same way", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    const guess = (value: string) =>
      outcome(() => connectionCheck(service({ password: MASKED_SECRET, access_value: value }, "2.0.0"), stored));
    const right = await guess("the-stored-secret");
    expect(await guess("a-wrong-guess")).toBe(right);
    // and neither gets the stored password to a value the caller typed for a field the new version calls a target
    expect(right).toMatch(/^rejected: .*credentials\.access_value changed/);
  });

  it("keeps the secret as it was when it is sent back masked", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    await expect(
      connectionCheck(service({ password: MASKED_SECRET, access_value: MASKED_SECRET }, "2.0.0"), stored)
    ).resolves.toMatchObject({ credentials: { password: "PW", access_value: "the-stored-secret" } });
  });
});

describe("what counts as a secret address", () => {
  const token = specOf({
    host: { type: "string" },
    password: { type: "string", airbyte_secret: true },
    security_token: { type: "string", airbyte_secret: true },
    api_base: { type: "string", airbyte_secret: true },
  });
  const stored = service({
    host: "db.example.com",
    password: "PW",
    security_token: "T1",
    api_base: "https://a.example",
  });
  const submitted = (more: any) => service({ host: "db.example.com", password: MASKED_SECRET, ...more });

  it("rotates a token whose name only contains the letters of an address word (`security_token`)", async () => {
    specsByVersion({ "1.0.0": token });
    expect(await outcome(() => connectionCheck(submitted({ security_token: "T2" }), stored))).toBe("accepted");
    await expect(
      getConfigObjectType("service").merge(
        structuredClone(stored) as any,
        {
          credentials: { password: MASKED_SECRET, security_token: "T2" },
        } as any
      )
    ).resolves.toMatchObject({ credentials: { security_token: "T2", password: "PW" } });
  });

  it("still refuses a replaced secret `api_base`, an alias that is no address word, in both flows", async () => {
    specsByVersion({ "1.0.0": token });
    expect(await outcome(() => connectionCheck(submitted({ api_base: "https://evil.example" }), stored))).toMatch(
      /^rejected: .*credentials\.api_base changed/
    );
    expect(
      await outcome(() =>
        getConfigObjectType("service").merge(
          structuredClone(stored) as any,
          {
            credentials: { password: MASKED_SECRET, api_base: "https://evil.example" },
          } as any
        )
      )
    ).toMatch(/^rejected: Cannot keep the saved secrets \(.*\) because credentials\.api_base changed/);
  });
});
