import { describe, expect, it } from "vitest";
import {
  describeVerification,
  describeVerifyOutcome,
  txtInstructionRows,
  unservableBeforeSave,
} from "../../lib/shared/domain-verification-ui";
import { DomainCheckResponse, type DomainVerificationInfo } from "../../lib/shared/domain-check-response";

// JITSU-304: the wording and decisions of the ownership row in the domains editor.

const txt = { host: "_jitsu-challenge.t.example.com", value: "jitsu-domain-verification=abc" };
const ancestors = [
  { scope: "example.com", host: "_jitsu-challenge.example.com", value: "jitsu-domain-verification=def" },
];

describe("describeVerification", () => {
  it("shows nothing when the server does not send the block (verification off)", () => {
    expect(describeVerification(undefined)).toBeUndefined();
  });

  it("a verified domain is a success, says where the proof was, and offers no action", () => {
    const b = describeVerification({ status: "verified", txt, verifiedVia: "example.com" })!;
    expect(b).toMatchObject({ tone: "success", label: "Ownership verified", canVerify: false });
    expect(b.description).toContain("example.com");
  });

  it("an unverified domain is a warning that says it is informational, and offers the action", () => {
    for (const status of ["none", "pending"] as const) {
      const b = describeVerification({ status, txt })!;
      expect(b).toMatchObject({ tone: "warning", canVerify: true });
      expect(b.description).toMatch(/traffic is not affected/);
    }
  });

  it("an existing (grandfathered) domain is information, and may still be verified", () => {
    expect(describeVerification({ status: "grandfathered", txt })).toMatchObject({ tone: "info", canVerify: true });
  });

  it("wildcards and an unconfigured server are information without an action", () => {
    expect(describeVerification({ status: "unsupported" })).toMatchObject({ tone: "info", canVerify: false });
    expect(describeVerification({ status: "unconfigured" })).toMatchObject({ tone: "info", canVerify: false });
  });
});

describe("describeVerification under enforce", () => {
  // Under enforce the export withholds an unverified name, so the text must not say that traffic is not affected.
  it("an unverified domain says it is not served until it is verified, and never that traffic is unaffected", () => {
    for (const status of ["none", "pending"] as const) {
      const b = describeVerification({ status, txt, enforced: true })!;
      expect(b).toMatchObject({ tone: "warning", canVerify: true });
      expect(b.description).toMatch(/not served/i);
      expect(b.description).not.toMatch(/not affected/i);
    }
  });

  it("is the same as before when the server does not say it enforces", () => {
    expect(describeVerification({ status: "pending", txt })!.description).toMatch(/not affected/i);
    expect(describeVerification({ status: "pending", txt, enforced: false })!.description).toMatch(/not affected/i);
  });

  it("does not change the text of a verified or an existing domain", () => {
    expect(describeVerification({ status: "grandfathered", txt, enforced: true })!.description).toContain(
      "keeps working"
    );
    expect(
      describeVerification({ status: "verified", txt, enforced: true, verifiedVia: "a.com" })!.description
    ).toContain("a.com");
  });
});

describe("describeVerifyOutcome", () => {
  it("has one clear message and tone per outcome", () => {
    expect(describeVerifyOutcome("verified").kind).toBe("success");
    expect(describeVerifyOutcome("not_found")).toMatchObject({
      kind: "info",
      message: expect.stringContaining("try again"),
    });
    expect(describeVerifyOutcome("held_by_other_workspace")).toMatchObject({
      kind: "warning",
      message: expect.stringContaining("support"),
    });
    expect(describeVerifyOutcome("unsupported").kind).toBe("info");
    expect(describeVerifyOutcome("error", "lookup of x failed: ESERVFAIL")).toMatchObject({
      kind: "error",
      message: expect.stringContaining("ESERVFAIL"),
    });
    expect(describeVerifyOutcome("error").message).toBe("The DNS lookup failed.");
  });
});

describe("txtInstructionRows", () => {
  it("is empty without records", () => {
    expect(txtInstructionRows(undefined)).toEqual({ own: [], ancestors: [] });
    expect(txtInstructionRows({ status: "unsupported" })).toEqual({ own: [], ancestors: [] });
  });

  it("lists the record of the domain, then those of its parents, none of them marked done before verification", () => {
    const rows = txtInstructionRows({ status: "pending", txt, ancestors });
    expect(rows.own).toEqual([{ name: txt.host, type: "TXT", value: txt.value, ok: false }]);
    expect(rows.ancestors).toEqual([
      { name: ancestors[0].host, type: "TXT", value: ancestors[0].value, ok: false, scope: "example.com" },
    ]);
  });

  it("marks the own record done once verified", () => {
    expect(txtInstructionRows({ status: "verified", txt }).own[0].ok).toBe(true);
  });
});

describe("txtInstructionRows for a name too long for its own record", () => {
  it("has no own row but still lists the parent records, so the instructions can be opened", () => {
    const rows = txtInstructionRows({
      status: "pending",
      ancestors: [{ scope: "example.com", host: "_jitsu-challenge.example.com", value: "jitsu-domain-verification=x" }],
    });
    expect(rows.own).toEqual([]);
    expect(rows.ancestors).toHaveLength(1);
    expect(txtInstructionRows({ status: "pending" })).toEqual({ own: [], ancestors: [] });
  });
});

describe("the response schema", () => {
  const info: DomainVerificationInfo = { status: "pending", txt, ancestors };

  it("keeps the verification block through validation on every kind of answer", () => {
    for (const answer of [
      { ok: true },
      { ok: false, reason: "pending_ssl" },
      { ok: false, reason: "used_by_other_workspace" },
      { ok: false, reason: "requires_cname_configuration", cnames: [{ name: "a", value: "b", ok: false }] },
    ]) {
      expect(DomainCheckResponse.parse({ ...answer, verification: info })).toMatchObject({ verification: info });
    }
  });

  it("still accepts every answer without the block, as an older server sends them", () => {
    expect(DomainCheckResponse.parse({ ok: true })).toEqual({ ok: true });
    expect(DomainCheckResponse.parse({ ok: false, reason: "invalid_domain_name" })).toEqual({
      ok: false,
      reason: "invalid_domain_name",
    });
  });

  it("refuses an unknown status", () => {
    expect(() => DomainCheckResponse.parse({ ok: true, verification: { status: "magic" } })).toThrow();
  });
});

// Under enforce a wildcard cannot be proven, so it is never provisioned or served. domain-check answers requires_verification for it, and the editor let that
// answer go on to the save, with a "Verification Required" badge next to a panel that says verification does not apply (review of 15 Dec 2026).
describe("a name that enforcement can never serve", () => {
  const wildcard = {
    ok: false,
    reason: "requires_verification",
    verification: { status: "unsupported", enforced: true },
  } as const;

  it("is said before saving, for a name whose verification is unsupported while the server enforces", () => {
    expect(unservableBeforeSave(wildcard as any)).toMatch(/would not be served/);
  });

  it("is not said for a name that only waits for its proof, for a name that is served, or outside enforce", () => {
    expect(
      unservableBeforeSave({
        ok: false,
        reason: "requires_verification",
        verification: { status: "pending", enforced: true },
      } as any)
    ).toBeUndefined();
    expect(
      unservableBeforeSave({ ok: true, verification: { status: "verified", enforced: true } } as any)
    ).toBeUndefined();
    expect(
      unservableBeforeSave({
        ok: false,
        reason: "requires_verification",
        verification: { status: "unsupported" },
      } as any)
    ).toBeUndefined();
    expect(unservableBeforeSave({ ok: true } as any)).toBeUndefined();
  });
});
