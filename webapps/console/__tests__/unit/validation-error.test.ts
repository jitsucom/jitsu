import { describe, expect, it } from "vitest";
import { z } from "zod";
import { describeIssue, validationApiError } from "../../lib/server/validation-error";

// A failed field is reported by where it is and what is wrong, never by the value that was submitted.
const SECRET = "SUBMITTED-SECRET-VALUE";

function issuesOf(schema: z.ZodTypeAny, value: unknown) {
  const result = schema.safeParse(value);
  if (result.success) throw new Error("expected the schema to reject the value");
  return result.error;
}

describe("describeIssue", () => {
  it("says a missing field is required, and a wrong type is expected to be another", () => {
    const error = issuesOf(z.object({ a: z.string(), b: z.number() }), { b: SECRET });
    expect(error.issues.map(describeIssue)).toEqual(["a: is required", "b: expected number"]);
  });

  it("does not quote the received value of an unknown enum member (zod's own message does)", () => {
    const error = issuesOf(z.object({ mode: z.enum(["upsert", "mirror"]) }), { mode: SECRET });
    expect(error.issues[0].message).toContain(SECRET);
    expect(describeIssue(error.issues[0])).toBe("mode: must be one of upsert, mirror");
  });

  it("does not quote a rejected literal", () => {
    const error = issuesOf(z.object({ version: z.literal(2) }), { version: SECRET });
    expect(describeIssue(error.issues[0])).toBe("version: has an unexpected value");
  });

  it("names unknown fields, at the top level and nested", () => {
    expect(describeIssue(issuesOf(z.object({ a: z.string() }).strict(), { a: "x", extra: 1 }).issues[0])).toBe(
      "unknown field(s) extra"
    );
    expect(
      describeIssue(
        issuesOf(z.object({ o: z.object({ a: z.string() }).strict() }), { o: { a: "x", extra: 1 } }).issues[0]
      )
    ).toBe("o: unknown field(s) extra");
  });

  it("keeps the rule of a format or size check, with a dotted path", () => {
    const error = issuesOf(z.object({ list: z.array(z.object({ id: z.string().min(3) })) }), { list: [{ id: "x" }] });
    expect(describeIssue(error.issues[0])).toMatch(/^list\.0\.id: .*3/);
  });

  it("never contains the submitted value, whatever the issue kind", () => {
    const schema = z.object({
      regex: z.string().regex(/^\d+$/),
      email: z.string().email(),
      enum: z.enum(["a", "b"]),
      lit: z.literal("x"),
      num: z.number().min(5),
      url: z.string().url(),
    });
    const error = issuesOf(schema, { regex: SECRET, email: SECRET, enum: SECRET, lit: SECRET, num: 1, url: SECRET });
    for (const issue of error.issues) expect(describeIssue(issue)).not.toContain(SECRET);
  });
});

describe("validationApiError", () => {
  it("is a 400 whose message and response object name the fields and carry no value", () => {
    const error = validationApiError(
      "stream settings",
      issuesOf(z.object({ id: z.string().regex(/^\d+$/) }), { id: SECRET })
    );
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/^Invalid stream settings: id: /);
    expect(error.responseObject).toMatchObject({ issues: [{ path: ["id"], code: "invalid_string" }] });
    expect(JSON.stringify({ message: error.message, responseObject: error.responseObject })).not.toContain(SECRET);
  });

  it("joins several fields in one message", () => {
    const error = validationApiError("stream settings", issuesOf(z.object({ a: z.string(), b: z.string() }), {}));
    expect(error.message).toBe("Invalid stream settings: a: is required; b: is required");
  });
});
