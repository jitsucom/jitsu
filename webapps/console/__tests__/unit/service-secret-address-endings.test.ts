import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: a secret address is recognised by its name, and a compact lowercase name is one word (`dbhost`, `serveraddress`)
// that the whole-word rule cannot split. A list of prefixes missed the next name each round (review of the compact names):
// `dbhost` and `serveraddress` were accepted when replaced while the password stayed masked, inside a list and at the top
// level alike. What makes such a name an address is how it ends, so a word that ends with an address word is one, and the
// few ordinary words that end that way (`ghost`, `curl`, `observer`) are not.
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

const ADDRESS_NAMES = [
  "dbhost",
  "pghost",
  "mongohost",
  "serveraddress",
  "ipaddress",
  "dburl",
  "baseurl",
  "apiurl",
  "webhookuri",
  "sqlserver",
  "subdomain",
  "bulkendpoint",
  "dbHost",
  "DBHost",
  "db_hosts",
];
const OTHER_NAMES = ["security_token", "token_curl", "ghost_key", "observer_key", "client_secret", "refresh_token"];

describe("a secret field with a compact address name", () => {
  it.each(ADDRESS_NAMES)("refuses a new %s inside a list while the password stays masked", async field => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({
        password: secret,
        stores: { type: "array", items: { type: "object", properties: { [field]: secret } } },
      })
    );
    const stored = service({ password: "PW", stores: [{ [field]: "good.example" }] });
    const submitted = service({ password: MASKED_SECRET, stores: [{ [field]: "attacker.example" }] });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: .*credentials\.stores\.0\./);
  });

  it.each(ADDRESS_NAMES)("refuses a new %s at the top level while the password stays masked", async field => {
    mocks.findUnique.mockImplementation(async () => specOf({ password: secret, [field]: secret }));
    const stored = service({ password: "PW", [field]: "good.example" });
    const submitted = service({ password: MASKED_SECRET, [field]: "attacker.example" });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(
      new RegExp(`^rejected: .*credentials\\.${field}`)
    );
  });

  it("answers a right and a wrong guess of a stored dbhost the same way", async () => {
    mocks.findUnique.mockImplementation(async () => specOf({ password: secret, dbhost: secret }));
    const stored = service({ password: "PW", dbhost: "good.example" });
    const right = await outcome(() =>
      connectionCheck(service({ password: MASKED_SECRET, dbhost: "good.example" }), stored)
    );
    const wrong = await outcome(() =>
      connectionCheck(service({ password: MASKED_SECRET, dbhost: "other.example" }), stored)
    );
    expect(wrong).toBe(right);
  });

  it.each(OTHER_NAMES)("accepts a rotated %s: it is no address", async field => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({
        password: secret,
        [field]: secret,
        stores: { type: "array", items: { type: "object", properties: { [field]: secret } } },
      })
    );
    const stored = service({ password: "PW", [field]: "old", stores: [{ [field]: "old" }] });
    const submitted = service({ password: MASKED_SECRET, [field]: "new", stores: [{ [field]: "new" }] });
    expect(await outcome(() => connectionCheck(submitted, stored))).toBe("accepted");
  });

  it("accepts the address sent back as it was read (masked)", async () => {
    mocks.findUnique.mockImplementation(async () => specOf({ password: secret, dbhost: secret }));
    const stored = service({ password: "PW", dbhost: "good.example" });
    const result = await connectionCheck(service({ password: MASKED_SECRET, dbhost: MASKED_SECRET }), stored);
    expect(result.credentials).toEqual({ password: "PW", dbhost: "good.example" });
  });
});
