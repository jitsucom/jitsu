import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: a secret address is recognised by its name, and both name rules kept a trailing number in the word: `host2`,
// `endpoint2`, `api_url2` and `baseurl2` (a second address, such as a fallback host) were no address, and replacing one while
// the password stayed masked was accepted, inside a list and at the top level alike. The number does not change what the
// word is. A name with no address word (`security_token2`) is still no address.
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-numbered-addresses";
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

const NUMBERED_ADDRESS_NAMES = [
  "api_url2",
  "baseurl2",
  "host2",
  "url1",
  "endpoint2",
  "dbhost2",
  "apiUrl2",
  "Host10",
  "db_host_2",
];
const NUMBERED_OTHER_NAMES = ["security_token2", "token_curl2", "client_secret1", "key2"];

describe("a secret field with a numbered address name", () => {
  it.each(NUMBERED_ADDRESS_NAMES)("refuses a new %s inside a list while the password stays masked", async field => {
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

  it.each(NUMBERED_ADDRESS_NAMES)("refuses a new %s at the top level while the password stays masked", async field => {
    mocks.findUnique.mockImplementation(async () => specOf({ password: secret, [field]: secret }));
    const stored = service({ password: "PW", [field]: "good.example" });
    const submitted = service({ password: MASKED_SECRET, [field]: "attacker.example" });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(
      new RegExp(`^rejected: .*credentials\\.${field}`)
    );
  });

  it.each(NUMBERED_OTHER_NAMES)("accepts a rotated %s: it is no address", async field => {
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

  it("accepts the numbered address sent back as it was read (masked)", async () => {
    mocks.findUnique.mockImplementation(async () => specOf({ password: secret, host2: secret }));
    const stored = service({ password: "PW", host2: "good.example" });
    const result = await connectionCheck(service({ password: MASKED_SECRET, host2: MASKED_SECRET }), stored);
    expect(result.credentials).toEqual({ password: "PW", host2: "good.example" });
  });
});
