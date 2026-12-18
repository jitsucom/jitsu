import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: the field names under a secret object are the caller's, and the connection check needs only workspace membership.
// The name rules used regular expressions that backtrack over a long run of digits (`\d+$`) or capitals (the initialism
// split), which takes time quadratic in the length of the name: a key of 80,000 digits held the console worker for four
// seconds. The words of a name are now read in one pass.
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-long-names";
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

const secretObject = specOf({
  password: secret,
  creds: { type: "object", airbyte_secret: true, properties: { x: { type: "string" } } },
});
const LENGTH = 100_000;
// well above a linear scan (a few milliseconds), well below the quadratic one (seconds at this length)
const LIMIT_MS = 1500;

describe("a very long field name under a secret object", () => {
  it.each([
    ["digits and then a letter", "1".repeat(LENGTH) + "a"],
    ["capitals and then a digit", "A".repeat(LENGTH) + "1"],
    ["capitals and then a lowercase letter", "A".repeat(LENGTH) + "b"],
    ["letters", "a".repeat(LENGTH)],
    ["separators", "_".repeat(LENGTH) + "a"],
  ])("is judged in linear time: %s", async (_label, key) => {
    mocks.findUnique.mockImplementation(async () => secretObject);
    const stored = service({ password: "PW", creds: { x: "1" } });
    const submitted = service({ password: MASKED_SECRET, creds: { x: "1", [key]: "v" } });
    const started = Date.now();
    await outcome(() => connectionCheck(submitted, stored));
    expect(Date.now() - started).toBeLessThan(LIMIT_MS);
  });

  it("still takes a long name that ends with an address word for an address", async () => {
    mocks.findUnique.mockImplementation(async () =>
      specOf({ password: secret, [`${"a".repeat(LENGTH)}host`]: secret })
    );
    const field = `${"a".repeat(LENGTH)}host`;
    const stored = service({ password: "PW", [field]: "good.example" });
    const submitted = service({ password: MASKED_SECRET, [field]: "attacker.example" });
    const started = Date.now();
    const result = await outcome(() => connectionCheck(submitted, stored));
    expect(Date.now() - started).toBeLessThan(LIMIT_MS);
    expect(result).toMatch(/^rejected: /);
  });
});
