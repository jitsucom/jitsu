import { describe, expect, it, vi } from "vitest";

// JITSU-304 phase 2. The audit table is optional (CONSOLE_ENABLE_AUDIT_LOG is off by default), so the log line is the only trace of an admin's grant or
// removal of a claim in most deployments. It has to carry the reason the admin gave, or nobody can tell afterwards why a hostname's routing changed.
const logged = vi.hoisted(() => ({ warnings: [] as string[], created: 0 }));
vi.mock("../../lib/server/log", () => {
  const entry = (level: string) => ({
    log: (...args: unknown[]) => {
      if (level === "warn") logged.warnings.push(args.map(String).join(" "));
    },
    withCause: () => ({ log: () => {} }),
  });
  return {
    getServerLog: () => ({
      atWarn: () => entry("warn"),
      atError: () => entry("error"),
      atInfo: () => entry("info"),
      atDebug: () => entry("debug"),
    }),
  };
});
vi.mock("../../lib/server/db", () => ({
  db: {
    prisma: () => ({
      auditLog: {
        create: async () => {
          logged.created++;
        },
      },
    }),
  },
}));
vi.mock("../../lib/server/account-alerts", () => ({ dispatchAccountAlert: async () => {} }));

import { domainClaimAuditLog } from "../../lib/server/audit-log";

describe("domainClaimAuditLog with the audit table off", () => {
  it("writes nothing to the table and logs who did what, with the reason", async () => {
    await domainClaimAuditLog(
      { internalId: "admin-1", email: "admin@example.com", authType: "bearer" },
      { action: "grant", workspaceId: "ws-1", domain: "t.example.com", before: "pending", after: "grandfathered" },
      "ticket 42: customer lost DNS access"
    );
    expect(logged.created).toBe(0);
    expect(logged.warnings).toHaveLength(1);
    expect(logged.warnings[0]).toContain("admin@example.com");
    expect(logged.warnings[0]).toContain("grant");
    expect(logged.warnings[0]).toContain("t.example.com");
    expect(logged.warnings[0]).toContain("ws-1");
    expect(logged.warnings[0]).toContain("ticket 42: customer lost DNS access");
  });

  it("keeps a reason with a line break on one line, so it cannot add or alter a log line", async () => {
    logged.warnings.length = 0;
    await domainClaimAuditLog(
      { internalId: "admin-1", email: "admin@example.com", authType: "bearer" },
      { action: "remove", workspaceId: "ws-1", domain: "t.example.com", before: "verified", after: "pending" },
      "first line\nFORGED log line\u001b[31m"
    );
    expect(logged.warnings[0]).not.toMatch(/[\u0000-\u001f]/);
    expect(logged.warnings[0]).toContain("first line");
  });
});
