import { beforeEach, describe, expect, it, vi } from "vitest";
import Ajv from "ajv";

// JITSU-284: the form leaves the defaults out of a saved row of a list that holds a mask, because the server compares the row
// with the stored one. An object nested in the row (`settings: {}`) holds no mask of its own, so it was not recognised as part
// of the row: the form wrote its default, and Ajv's `useDefaults` in the inline validation wrote it too. Save and Test then
// refused the list as "changed" after nothing but a rename. The row is passed down to the objects inside it.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));
import { applyServiceSpecDefaults, serviceUnmaskOptions } from "../../lib/schema/service-defaults";
import { unmaskSecretsFromOriginal } from "../../lib/schema/secrets";
import { MASKED_SECRET } from "../../lib/schema/destinations";
import {
  defaultDeferred,
  initialValueFor,
  isInMaskedRow,
  shownValueFor,
  validateOnCopy,
} from "../../lib/schema/masked-errors";

const retries = { type: "integer", default: 3 };
const row = { token: MASKED_SECRET, settings: {} };

describe("an object nested in a saved row that holds a mask", () => {
  const nested = ["accounts", "0", "settings"];

  it("is part of the row when the form says so", () => {
    expect(isInMaskedRow(row.settings, nested, true)).toBe(true);
    expect(isInMaskedRow(row.settings, nested)).toBe(false);
    expect(isInMaskedRow(row, ["accounts", "0"])).toBe(true);
  });

  it("gets no default written, and shows the default it does not write", () => {
    expect(initialValueFor(row.settings, "retries", retries, nested, true)).toBeUndefined();
    expect(defaultDeferred(row.settings, "retries", retries, nested, true)).toBe(true);
    expect(shownValueFor(row.settings, "retries", retries, nested, true)).toBe(3);
  });

  it("keeps a value it has", () => {
    expect(shownValueFor({ retries: 5 }, "retries", retries, nested, true)).toBe(5);
  });

  it("still gets the default when no row above it holds a mask", () => {
    expect(initialValueFor({}, "retries", retries, nested, false)).toEqual({ value: 3 });
    expect(initialValueFor({}, "retries", retries, ["settings"], false)).toEqual({ value: 3 });
  });
});

describe("the inline validation of a field of a saved row", () => {
  const schema = {
    type: "object",
    properties: { retries: { type: "integer", default: 3 } },
  };
  const compile = () => new Ajv({ allErrors: false, strictSchema: false, useDefaults: true }).compile(schema);

  it("does not write the defaults into the row it checks", () => {
    const live: any = {};
    expect(validateOnCopy(compile(), live, true)).toBe(true);
    expect(live).toEqual({});
  });

  it("writes them as before outside a saved row", () => {
    const live: any = {};
    expect(validateOnCopy(compile(), live)).toBe(true);
    expect(live).toEqual({ retries: 3 });
  });
});

describe("the server's answer for the row the form leaves as it was", () => {
  const specs = {
    specs: {
      connectionSpecification: {
        type: "object",
        properties: {
          accounts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                token: { type: "string", airbyte_secret: true },
                settings: { type: "object", properties: { retries } },
              },
            },
          },
        },
      },
    },
  };
  const service = (credentials: any) => ({
    id: "svc1",
    workspaceId: "ws1",
    type: "service",
    package: "airbyte/source-nested-defaults",
    version: "1.0.0",
    credentials,
  });
  beforeEach(() => mocks.findUnique.mockReset());

  it("accepts the row untouched (the nested default is the server's to add)", async () => {
    mocks.findUnique.mockImplementation(async () => specs);
    const stored = service({ accounts: [{ token: "T", settings: {} }] });
    const sent = service({ accounts: [{ token: MASKED_SECRET, settings: {} }] });
    const unmasked = unmaskSecretsFromOriginal(
      sent,
      stored,
      stored,
      await serviceUnmaskOptions("service", stored, sent)
    );
    const result = await applyServiceSpecDefaults("service", unmasked, stored);
    expect((result as any).credentials.accounts[0].settings).toEqual({ retries: 3 });
  });
});
