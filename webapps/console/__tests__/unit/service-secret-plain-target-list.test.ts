import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: with no usable spec the read masks every entry of a list of targets, and a list sent back in plain text was
// compared with the stored one: a wrong guess was refused and a right one went on to the connector, which tells a workspace
// member whether a hidden list is right. A list that holds no mask, at a position that holds a stored secret, is a change
// whatever it holds, as a plain secret address is; only that the list is saved is looked at.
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

describe("a plain list of targets on a service with no usable spec", () => {
  const stored = service({ hosts: ["db1.example", "db2.example"], password: "PW" });
  const sent = (hosts: string[]) => service({ hosts, password: MASKED_SECRET });

  it("answers a right and a wrong guess of the hidden list the same way", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const right = await outcome(() => connectionCheck(sent(["db1.example", "db2.example"]), stored));
    const wrong = await outcome(() => connectionCheck(sent(["db1.example", "attacker.example"]), stored));
    expect(right).toMatch(/^rejected: .*credentials\.hosts changed/);
    expect(wrong).toBe(right);
  });

  it("answers the same for an empty list, whatever is saved", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const nonEmpty = await outcome(() => connectionCheck(sent([]), stored));
    const empty = await outcome(() => connectionCheck(sent([]), service({ hosts: [], password: "PW" })));
    expect(empty).toBe(nonEmpty);
  });

  it("accepts the list sent back as it was read (every entry masked)", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ hosts: [MASKED_SECRET, MASKED_SECRET], password: MASKED_SECRET });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials).toEqual({ hosts: ["db1.example", "db2.example"], password: "PW" });
  });

  it("still refuses a half-masked list with a new entry", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ hosts: [MASKED_SECRET, "attacker.example"], password: MASKED_SECRET });
    expect(await outcome(() => connectionCheck(submitted, stored))).toMatch(/^rejected: /);
  });

  it("is not looked at when nothing is masked and the password is typed: no stored secret goes with it", async () => {
    mocks.findUnique.mockImplementation(async () => undefined);
    const submitted = service({ hosts: ["db1.example", "attacker.example"], password: "NEW" });
    const result = await connectionCheck(submitted, stored);
    expect(result.credentials.hosts).toEqual(["db1.example", "attacker.example"]);
  });
});
