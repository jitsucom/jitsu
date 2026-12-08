import { describe, expect, it } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";

// JITSU-321: a refusal the caller can act on has its own status. In production the response of an unexpected 500 is
// generic, so a refusal left at the default 500 would reach the user as "Internal server error" (and count as a 5xx).
const svc = () => new ConfigObjectsService({ prisma: deps().prisma });

describe("expected refusals carry their own status", () => {
  it("answers 409 for a domain claimed by another workspace", async () => {
    const name = `t-${randomId(8).toLowerCase()}.victim.example`;
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    await svc().create(a.user, a.workspace.id, "domain", { name }, { generateId: true });

    await expect(svc().create(b.user, b.workspace.id, "domain", { name }, { generateId: true })).rejects.toMatchObject({
      status: 409,
      message: `Domain ${name} is already in use by other workspace`,
    });
  });

  it("answers 409 for a stream domain claimed by another workspace", async () => {
    const name = `s-${randomId(8).toLowerCase()}.victim.example`;
    const a = await seedWorkspace();
    const b = await seedWorkspace();
    await deps().prisma.configurationObject.create({
      data: { workspaceId: a.workspace.id, type: "stream", config: { name: "site", domains: [name] } },
    });

    await expect(
      svc().create(b.user, b.workspace.id, "stream", { name: "mine", domains: [name] }, { generateId: true })
    ).rejects.toMatchObject({ status: 409 });
  });

  it("answers 400 for a name that is not a valid domain", async () => {
    const a = await seedWorkspace();
    await expect(
      svc().create(a.user, a.workspace.id, "domain", { name: "not a domain!" }, { generateId: true })
    ).rejects.toMatchObject({ status: 400, message: "Domain not a domain! is not a valid domain name" });
  });

  it("answers 400 for an object that fails its schema, and keeps the message the editor shows", async () => {
    const a = await seedWorkspace();
    await expect(
      svc().create(a.user, a.workspace.id, "stream", { domains: "not-an-array" } as any, { generateId: true })
    ).rejects.toMatchObject({ status: 400, message: "Failed to validate schema of stream" });
  });

  it("answers 403 when the API is asked to create a provisioned destination", async () => {
    const a = await seedWorkspace();
    await expect(
      svc().create(
        a.user,
        a.workspace.id,
        "destination",
        {
          name: "managed",
          destinationType: "redshift",
          authenticationMethod: "password",
          host: "test.redshift.amazonaws.com",
          username: "reader",
          password: "secret",
          database: "test",
          region: "us-east-1",
          provisioned: true,
        } as any,
        { generateId: true }
      )
    ).rejects.toMatchObject({ status: 403, message: expect.stringContaining("Can't create provisioned destination") });
  });
});
