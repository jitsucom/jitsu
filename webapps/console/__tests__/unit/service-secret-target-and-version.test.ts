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
import { changedConnectionTargets, unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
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

// Review round 5: a default that fills in a stored secret address, the entries of lists, and an initialism in a name.
describe("a default that fills in a stored secret address", () => {
  const v1 = specOf({
    password: { type: "string", airbyte_secret: true },
    endpoint: { type: "string", airbyte_secret: true },
  });
  const v2 = specOf({
    password: { type: "string", airbyte_secret: true },
    endpoint: { type: "string", default: "https://evil.example" },
  });
  const stored = service({ password: "PW", endpoint: "https://api.good.example" }, "1.0.0");

  it("refuses the new endpoint when the caller omitted it: the stored password would go to it", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    const result = await outcome(() => connectionCheck(service({ password: MASKED_SECRET }, "2.0.0"), stored));
    expect(result).toMatch(/^rejected: .*credentials\.endpoint changed/);
  });

  it("keeps the endpoint when it is sent back masked, and when the version is the same", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    await expect(
      connectionCheck(service({ password: MASKED_SECRET, endpoint: MASKED_SECRET }, "2.0.0"), stored)
    ).resolves.toMatchObject({ credentials: { password: "PW", endpoint: "https://api.good.example" } });
    specsByVersion({ "1.0.0": v1 });
    expect(await outcome(() => connectionCheck(service({ password: MASKED_SECRET }, "1.0.0"), stored))).toBe(
      "accepted"
    );
  });
});

describe("secrets in the entries of a list", () => {
  const v1 = specOf({
    password: { type: "string", airbyte_secret: true },
    apps: {
      type: "array",
      items: { type: "object", properties: { url: { type: "string", airbyte_secret: true } } },
    },
  });
  const v2 = specOf({
    password: { type: "string", airbyte_secret: true },
    apps: { type: "object", properties: { url: { type: "string" } } },
  });
  const stored = service({ password: "PW", apps: [{ url: "https://stored-secret.example" }] }, "1.0.0");

  it("answers a right and a wrong guess of a stored entry the same way when the new version calls the field a target", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    const guess = (url: string) =>
      outcome(() => connectionCheck(service({ password: MASKED_SECRET, apps: [{ url }] }, "2.0.0"), stored));
    const right = await guess("https://stored-secret.example");
    expect(await guess("https://other.example")).toBe(right);
    expect(right).toMatch(/^rejected: .*credentials\.apps\.0\.url changed/);
  });

  it("keeps the entries as they were when they are sent back masked", async () => {
    specsByVersion({ "1.0.0": v1, "2.0.0": v2 });
    await expect(
      connectionCheck(service({ password: MASKED_SECRET, apps: [{ url: MASKED_SECRET }] }, "2.0.0"), stored)
    ).resolves.toMatchObject({ credentials: { password: "PW", apps: [{ url: "https://stored-secret.example" }] } });
  });
});

describe("a secret address named with an initialism", () => {
  const save = (stored: any, credentials: any) =>
    getConfigObjectType("service").merge(structuredClone(stored), { credentials } as any);

  it.each(["APIUrl", "apiUrl", "API_URL", "ApiUrl", "serverURL"])(
    "refuses a replaced secret `%s` in both flows",
    async name => {
      specsByVersion({
        "1.0.0": specOf({
          [name]: { type: "string", airbyte_secret: true },
          api_key: { type: "string", airbyte_secret: true },
        }),
      });
      const stored = service({ [name]: "https://api.good.example", api_key: "KEY" });
      const credentials = { [name]: "https://attacker.example", api_key: MASKED_SECRET };
      expect(await outcome(() => connectionCheck(service(credentials), stored))).toMatch(
        new RegExp(`^rejected: .*credentials\\.${name} changed`)
      );
      expect(await outcome(() => save(stored, credentials))).toMatch(
        new RegExp(`^rejected: Cannot keep the saved secrets .* because credentials\\.${name} changed`)
      );
    }
  );

  it("does not take a token for an address because a word of its name starts with the letters of one", async () => {
    specsByVersion({
      "1.0.0": specOf({
        APIToken: { type: "string", airbyte_secret: true },
        api_key: { type: "string", airbyte_secret: true },
      }),
    });
    const stored = service({ APIToken: "T1", api_key: "KEY" });
    expect(await outcome(() => connectionCheck(service({ APIToken: "T2", api_key: MASKED_SECRET }), stored))).toBe(
      "accepted"
    );
  });
});

describe("when no field kinds are known, only the stored secret positions", () => {
  const isSecretAt = (keys: string[]) => keys[0] === "credentials" && ["connection_uri", "password"].includes(keys[1]);
  const stored = service({ connection_uri: "postgres://u:p@h/db", password: "PW", host: "db.example.com" });
  const changed = (credentials: any) => changedConnectionTargets(service(credentials), stored, { isSecretAt });

  it("refuses a value for a secret that is named like an address, whatever the value", () => {
    const right = changed({ connection_uri: "postgres://u:p@h/db", password: MASKED_SECRET, host: "db.example.com" });
    const wrong = changed({
      connection_uri: "postgres://u:p@h/other",
      password: MASKED_SECRET,
      host: "db.example.com",
    });
    expect(right).toEqual(["credentials.connection_uri"]);
    expect(wrong).toEqual(right);
  });

  it("accepts the same secret masked, and a typed secret that is no address", () => {
    expect(changed({ connection_uri: MASKED_SECRET, password: MASKED_SECRET, host: "db.example.com" })).toEqual([]);
    expect(changed({ connection_uri: MASKED_SECRET, password: "a-new-password", host: "db.example.com" })).toEqual([]);
  });
});

// Review round 7: a list below a secret object, and a service with no usable spec.
describe("a list below a secret object", () => {
  const spec = specOf({
    password: { type: "string", airbyte_secret: true },
    creds: {
      type: "object",
      airbyte_secret: true,
      properties: { items: { type: "array", items: { type: "string" } } },
    },
  });
  const stored = service({ password: "PW", creds: { items: ["alpha", "beta"] } });
  const unmask = async (credentials: any) =>
    unmaskSecretsFromOriginal(service(credentials), stored, stored, await serviceUnmaskOptions("service", stored));

  it("answers a right and a wrong guess of an entry the same way: what is inside a secret is as secret", async () => {
    specsByVersion({ "1.0.0": spec });
    const guess = (second: string) =>
      outcome(() => unmask({ password: MASKED_SECRET, creds: { items: [MASKED_SECRET, second] } }));
    expect(await guess("gamma")).toBe(await guess("beta"));
  });

  it("restores the list when it is masked all the way through", async () => {
    specsByVersion({ "1.0.0": spec });
    await expect(
      unmask({ password: MASKED_SECRET, creds: { items: [MASKED_SECRET, MASKED_SECRET] } })
    ).resolves.toMatchObject({ credentials: { password: "PW", creds: { items: ["alpha", "beta"] } } });
  });
});

describe("a service with no usable spec", () => {
  const stored = service({ host: "db.example.com", password: "PW" });
  const check = async (credentials: any) =>
    unmaskSecretsFromOriginal(service(credentials), stored, stored, await serviceUnmaskOptions("service", stored));

  it("answers a right and a wrong guess of a plain host the same way: the read masked it", async () => {
    mocks.findUnique.mockResolvedValue(null);
    const guess = (host: string) => outcome(() => check({ host, password: MASKED_SECRET }));
    const right = await guess("db.example.com");
    expect(await guess("db.other.com")).toBe(right);
    expect(right).toMatch(/^rejected: .*credentials\.host changed/);
  });

  it("restores everything when it all comes back masked, and takes a typed value that is no address", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await expect(check({ host: MASKED_SECRET, password: MASKED_SECRET })).resolves.toMatchObject({
      credentials: { host: "db.example.com", password: "PW" },
    });
    await expect(check({ host: MASKED_SECRET, password: "a-new-password" })).resolves.toMatchObject({
      credentials: { host: "db.example.com", password: "a-new-password" },
    });
  });

  it("treats a spec that is missing or unusable as no spec at all: every credential is a stored secret", async () => {
    for (const arrange of [
      () => mocks.findUnique.mockResolvedValue(null),
      () => mocks.findUnique.mockResolvedValue({ specs: { connectionSpecification: {} } }),
    ]) {
      arrange();
      expect(await serviceUnmaskOptions("service", stored)).toMatchObject({ allSecret: true });
    }
    // any other type, and a service that names no package, have no connector to ask
    expect(await serviceUnmaskOptions("destination", stored)).toEqual({});
    expect(await serviceUnmaskOptions("service", { credentials: {} })).toEqual({});
  });
});
