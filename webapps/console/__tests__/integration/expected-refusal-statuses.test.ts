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
  it("does not return the saved secrets when an update fails validation", async () => {
    // On an update the object that is validated is the stored config merged with the patch, so it holds secrets that a
    // normal read masks. The 400 names the fields that failed; it does not hand the object back.
    const a = await seedWorkspace();
    const { id } = await svc().create(
      a.user,
      a.workspace.id,
      "destination",
      {
        name: "Redshift",
        destinationType: "redshift",
        authenticationMethod: "password",
        host: "test.redshift.amazonaws.com",
        username: "reader",
        password: "STORED-SECRET-PASSWORD-123",
        database: "test",
        region: "us-east-1",
      },
      { generateId: true }
    );
    for (const patch of [{ region: 12345 }, { name: 5 }]) {
      const error: any = await svc()
        .update(a.user, a.workspace.id, "destination", id, patch as any)
        .catch(e => e);
      expect(error).toMatchObject({ status: 400, message: "Failed to validate schema of destination" });
      expect(error.responseObject.object).toBeUndefined();
      expect(error.responseObject.error.issues.length).toBeGreaterThan(0);
      expect(JSON.stringify({ message: error.message, responseObject: error.responseObject })).not.toContain(
        "STORED-SECRET-PASSWORD-123"
      );
    }
  });
  it("answers 400 for a destination type that does not exist, with the name the caller used", async () => {
    // `destinationType` is a free string in the base schema, so the unknown name is only found when the type's own
    // schema is chosen. That is the caller's mistake, not an unexpected failure.
    const a = await seedWorkspace();
    await expect(
      svc().create(
        a.user,
        a.workspace.id,
        "destination",
        { name: "x", destinationType: "no-such-destination" } as any,
        {
          generateId: true,
        }
      )
    ).rejects.toMatchObject({ status: 400, message: "Unknown destination type 'no-such-destination'" });
  });

  it("keeps a very long destination type name out of the message", async () => {
    const a = await seedWorkspace();
    const error: any = await svc()
      .create(a.user, a.workspace.id, "destination", { name: "x", destinationType: "z".repeat(5000) } as any, {
        generateId: true,
      })
      .catch(e => e);
    expect(error.status).toBe(400);
    expect(error.message.length).toBeLessThan(200);
  });
});
