import { z } from "zod";
import { Simplify } from "type-fest";

/** JITSU-304: where the proof of ownership of a domain stands. Present only when DOMAIN_VERIFICATION is on. */
export const DomainVerificationInfo = z.object({
  status: z.enum(["none", "pending", "verified", "grandfathered", "unsupported", "unconfigured"]),
  // the record to add for the domain itself, and the records that would prove an ancestor (and so everything below it)
  txt: z.object({ host: z.string(), value: z.string() }).optional(),
  ancestors: z.array(z.object({ scope: z.string(), host: z.string(), value: z.string() })).optional(),
  verifiedVia: z.string().optional(),
  // present (true) only when the server enforces: a name that is not verified is then not served, and the text says so
  enforced: z.boolean().optional(),
  lastCheckedAt: z.string().optional(),
  lastError: z.string().optional(),
});
export type DomainVerificationInfo = z.infer<typeof DomainVerificationInfo>;

export const DomainCheckResponse = z.union([
  z.object({
    ok: z.literal(true),
    reason: z.never().optional(),
    verification: DomainVerificationInfo.optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.union([
      z.literal("used_by_other_workspace"),
      z.literal("invalid_domain_name"),
      z.literal("pending_ssl"),
      z.literal("requires_verification"),
      z.literal("internal_error"),
    ]),
    cnames: z.never().optional(),
    // under enforce, for used_by_other_workspace: the claim that holds the name is verified, so it can lapse and be taken over by proving the name
    transferable: z.boolean().optional(),
    verification: DomainVerificationInfo.optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.literal("requires_cname_configuration"),
    cnames: z.array(z.object({ name: z.string(), value: z.string(), ok: z.boolean() })),
    verification: DomainVerificationInfo.optional(),
  }),
]);

export type DomainCheckResponse = Simplify<z.infer<typeof DomainCheckResponse>>;
