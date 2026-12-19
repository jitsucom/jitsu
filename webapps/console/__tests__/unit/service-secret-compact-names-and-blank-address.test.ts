import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: two regressions of the last round, found in review:
// - the secret address of a list item was judged by the loose substring name rule, which finds `uri` inside `security_token`:
//   re-entering a list to rotate a token was refused. The compact address names (`baseurl`) are listed by their parts instead;
// - a blank address on a service with no usable spec was refused only when the saved one was not empty, and the read masks an
//   empty and a non-empty address alike: the answer told a member which one was saved. Only that the field is saved counts.
// The sequence is the one of the connection check: the unmask step, then the spec defaults.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";

const PKG = "airbyte/source-compact-names";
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

describe("secret fields inside a list", () => {
  const listSpec = (field: string) =>
    specOf({
      password: { type: "string", airbyte_secret: true },
      stores: {
        type: "array",
        items: { type: "object", properties: { [field]: { type: "string", airbyte_secret: true } } },
      },
    });

  it("accepts a token rotated in the re-entered list while the password stays masked", async () => {
    mocks.findUnique.mockImplementation(async () => listSpec("security_token"));
    const stored = service({ password: "PW", stores: [{ security_token: "T1" }] });
    const submitted = service({ password: MASKED_SECRET, stores: [{ security_token: "T2" }] });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials).toEqual({ password: "PW", stores: [{ security_token: "T2" }] });
  });

  it.each(["baseurl", "apiurl", "serverurl", "webhookurl", "BaseUrl", "hostname"])(
    "refuses a new %s while the password stays masked",
    async field => {
      mocks.findUnique.mockImplementation(async () => listSpec(field));
      const stored = service({ password: "PW", stores: [{ [field]: "https://good.example" }] });
      const submitted = service({ password: MASKED_SECRET, stores: [{ [field]: "https://attacker.example" }] });
      expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: .*credentials\.stores\.0\./);
    }
  );

  it.each(["security_token", "token_curl", "secure_key", "ghostwriter"])(
    "does not take %s for an address",
    async field => {
      mocks.findUnique.mockImplementation(async () => listSpec(field));
      const stored = service({ password: "PW", stores: [{ [field]: "old" }] });
      const submitted = service({ password: MASKED_SECRET, stores: [{ [field]: "new" }] });
      expect(await outcome(() => connectionCheck(submitted, stored))).toBe("accepted");
    }
  );
});

describe("a blank address on a service with no usable spec", () => {
  const blank = service({ endpoint: "", password: MASKED_SECRET });

  it("answers the same whether the saved address is empty or not", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const saved = await outcome(() =>
      connectionCheck(blank, service({ endpoint: "https://good.example", password: "PW" }))
    );
    const savedEmpty = await outcome(() => connectionCheck(blank, service({ endpoint: "", password: "PW" })));
    expect(saved).toMatch(/^rejected: .*credentials\.endpoint changed/);
    expect(savedEmpty).toBe(saved);
  });

  it("accepts a blank address for a field the saved service does not have", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const result = await connectionCheck(blank, service({ password: "PW" }));
    expect(result.credentials).toEqual({ endpoint: "", password: "PW" });
  });
});
