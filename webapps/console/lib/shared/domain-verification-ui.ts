import type { DomainCheckResponse, DomainVerificationInfo } from "./domain-check-response";

// JITSU-304: the wording of the ownership proof in the domains editor, kept apart from the component so it can be tested.
// Phase 0 only shows the state: nothing is withheld, and the text says so (observe mode).

export type VerificationBadge = {
  tone: "success" | "info" | "warning";
  label: string;
  description: string;
  /** Whether a "Verify" action makes sense. */
  canVerify: boolean;
};

export function describeVerification(v: DomainVerificationInfo | undefined): VerificationBadge | undefined {
  if (!v) {
    return undefined;
  }
  switch (v.status) {
    case "verified":
      return {
        tone: "success",
        label: "Ownership verified",
        description: v.verifiedVia ? `Proven by the DNS record of ${v.verifiedVia}.` : "Proven by a DNS record.",
        canVerify: false,
      };
    case "grandfathered":
      return {
        tone: "info",
        label: "Existing domain",
        description: "This domain was set up before ownership verification. It keeps working.",
        canVerify: true,
      };
    case "unsupported":
      return {
        tone: "info",
        label: "Not applicable",
        description: "Ownership verification does not apply to wildcard domains or single-label names.",
        canVerify: false,
      };
    case "unconfigured":
      return {
        tone: "info",
        label: "Verification unavailable",
        description: "Ownership verification is switched on but not configured on this server.",
        canVerify: false,
      };
    default:
      return {
        tone: "warning",
        label: "Ownership not verified",
        description: v.enforced
          ? "This domain is not served until its ownership is verified: events sent to it by hostname are not routed to this workspace. Add a TXT record to prove you control it."
          : "Add a TXT record to prove you control this domain. This is informational for now: your traffic is not affected.",
        canVerify: true,
      };
  }
}

export type VerifyOutcome = "verified" | "not_found" | "held_by_other_workspace" | "error" | "unsupported";

export function describeVerifyOutcome(
  outcome: VerifyOutcome,
  error?: string
): { kind: "success" | "info" | "warning" | "error"; message: string } {
  switch (outcome) {
    case "verified":
      return { kind: "success", message: "Domain ownership verified." };
    case "not_found":
      return {
        kind: "info",
        message:
          "We could not find the TXT record yet. DNS changes can take a while to spread: try again in a few minutes.",
      };
    case "held_by_other_workspace":
      return {
        kind: "warning",
        message: "This domain is already verified by another workspace. Contact support if you believe it is yours.",
      };
    case "unsupported":
      return { kind: "info", message: "Ownership verification does not apply to this name." };
    default:
      return {
        kind: "error",
        message: error ? `The DNS lookup failed (${error}). Try again later.` : "The DNS lookup failed.",
      };
  }
}

/** The rows for the instructions table: the record for the domain itself, then the records that would prove a parent zone. */
export function txtInstructionRows(v: DomainVerificationInfo | undefined) {
  if (!v || (!v.txt && !v.ancestors?.length)) {
    return { own: [], ancestors: [] };
  }
  const ok = v.status === "verified";
  return {
    own: v.txt ? [{ name: v.txt.host, type: "TXT", value: v.txt.value, ok }] : [],
    ancestors: (v.ancestors ?? []).map(a => ({ name: a.host, type: "TXT", value: a.value, ok: false, scope: a.scope })),
  };
}

/**
 * What the editor says before it saves a name that the server enforcing ownership can never serve: a wildcard (or a single-label name) cannot be proven, so it is
 * never provisioned or exported. domain-check answers requires_verification for it, which reads as "prove it and it works": the verification block of the same
 * answer says the proof does not apply. Undefined for every other answer, including a name that only waits for its proof, and everything outside enforce.
 */
export function unservableBeforeSave(check: DomainCheckResponse | undefined): string | undefined {
  if (!check || check.ok || check.reason !== "requires_verification") {
    return undefined;
  }
  if (check.verification?.status !== "unsupported" || !check.verification.enforced) {
    return undefined;
  }
  return "Ownership of a wildcard domain cannot be verified, and this server does not serve a domain whose ownership is not verified: this domain would not be served. Add the exact hostnames instead.";
}
