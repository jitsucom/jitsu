import { beforeEach, describe, expect, it, vi } from "vitest";

// JITSU-284: the check that runs after the spec defaults are added (the second target check) must classify the fields the
// way the check before it does: by the connector spec (JITSU-285 kinds) and not by field names alone, and it must not
// compare a field the spec marks secret.

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../lib/server/db", () => ({
  db: { prisma: () => ({ source_spec: { findUnique: mocks.findUnique } }) },
}));

import { applyServiceSpecDefaults } from "../../lib/schema/service-defaults";

const PKG = "airbyte/source-second-check";
const spec = (properties: any) => ({ specs: { connectionSpecification: { type: "object", properties } } });
const service = (credentials: any) => ({
  id: "svc1",
  workspaceId: "ws1",
  type: "service",
  package: PKG,
  version: "1.0.0",
  credentials,
});

beforeEach(() => mocks.findUnique.mockReset());

describe("the check after the spec defaults", () => {
  it("accepts the edit of a harmless enum whose name looks like a target (`security_protocol`), the spec says it is harmless", async () => {
    mocks.findUnique.mockResolvedValue(
      spec({
        host: { type: "string" },
        password: { type: "string", airbyte_secret: true },
        security_protocol: { type: "string", enum: ["PLAINTEXT", "SASL_SSL"], default: "PLAINTEXT" },
      })
    );
    const stored = service({ host: "db.example.com", password: "s3cr3t", security_protocol: "PLAINTEXT" });
    const edited = service({ host: "db.example.com", password: "s3cr3t", security_protocol: "SASL_SSL" });
    await expect(applyServiceSpecDefaults("service", edited, stored)).resolves.toMatchObject({
      credentials: { security_protocol: "SASL_SSL" },
    });
  });

  it("does not compare a secret field whose name looks like a target: a right and a wrong plain guess get the same answer", async () => {
    mocks.findUnique.mockResolvedValue(
      spec({
        host: { type: "string" },
        connection_uri: { type: "string", airbyte_secret: true },
      })
    );
    const stored = service({ host: "db.example.com", connection_uri: "postgres://u:p@h/db" });
    const outcome = async (guess: string) => {
      try {
        await applyServiceSpecDefaults("service", service({ host: "db.example.com", connection_uri: guess }), stored);
        return "accepted";
      } catch (e: any) {
        return `rejected: ${e.message}`;
      }
    };
    const right = await outcome("postgres://u:p@h/db");
    const wrong = await outcome("postgres://u:p@h/other");
    expect(wrong).toBe(right);
  });

  it("still refuses a real change of the host while the stored secrets would go with it", async () => {
    mocks.findUnique.mockResolvedValue(
      spec({
        host: { type: "string" },
        password: { type: "string", airbyte_secret: true },
      })
    );
    const stored = service({ host: "db.example.com", password: "s3cr3t" });
    const moved = service({ host: "attacker.example.net", password: "s3cr3t" });
    await expect(applyServiceSpecDefaults("service", moved, stored)).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/credentials\.host changed/),
    });
  });

  it("adds nothing and checks nothing when the connector spec is not usable: the checks before it decide", async () => {
    mocks.findUnique.mockResolvedValue(undefined);
    const stored = service({ host: "db.example.com", password: "s3cr3t" });
    const moved = service({ host: "attacker.example.net", password: "s3cr3t" });
    // with no usable spec the defaults are not added, the object comes back as it is and the earlier checks decide
    await expect(applyServiceSpecDefaults("service", moved, stored)).resolves.toBe(moved);
  });
});
