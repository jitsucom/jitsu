import { describe, expect, it } from "vitest";
import { randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { DebugService } from "../../lib/server/debug-service";
import { http, HttpResponse } from "msw";
import { server } from "./support/msw";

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
  it.each(["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"])(
    "answers 400 for the destination type %s, a name every object has",
    async name => {
      // `coreDestinationsMap` is a plain object: an inherited name used to pass the lookup and crash on its missing
      // credentials, which is a generic 500 in production.
      const a = await seedWorkspace();
      await expect(
        svc().create(a.user, a.workspace.id, "destination", { name: "x", destinationType: name } as any, {
          generateId: true,
        })
      ).rejects.toMatchObject({ status: 400, message: `Unknown destination type '${name}'` });
    }
  );

  describe("stream write keys", () => {
    async function streamWithKey() {
      const a = await seedWorkspace();
      const { id } = await svc().create(
        a.user,
        a.workspace.id,
        "stream",
        { name: "site", privateKeys: [{ id: "k-kept", plaintext: "secret-1" }], publicKeys: [] } as any,
        { generateId: true }
      );
      const keys = async () =>
        ((await deps().prisma.configurationObject.findFirst({ where: { id } }))?.config as any).privateKeys as {
          id: string;
          hash?: string;
        }[];
      const update = (privateKeys: unknown[]) =>
        svc().update(a.user, a.workspace.id, "stream", id, { privateKeys } as any);
      return { keys, update };
    }

    it("answers 409 when a key that was removed is sent without its secret, and changes nothing", async () => {
      const { keys, update } = await streamWithKey();
      const before = await keys();
      await expect(update([{ id: "k-gone" }])).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("Reload the stream"),
      });
      expect(await keys()).toEqual(before);
    });

    it.each(["constructor", "toString", "__proto__"])(
      "treats the key id %s as unknown: 409, and no key without a hash is saved",
      async name => {
        const { keys, update } = await streamWithKey();
        const before = await keys();
        await expect(update([{ id: name }])).rejects.toMatchObject({ status: 409 });
        const after = await keys();
        expect(after).toEqual(before);
        expect(after.every(k => !!k.hash)).toBe(true);
      }
    );

    it("still keeps the hash of a key that is sent without a secret, which is the normal reload", async () => {
      const { keys, update } = await streamWithKey();
      const [original] = await keys();
      await update([{ id: "k-kept" }]);
      const [after] = await keys();
      expect(after.id).toBe("k-kept");
      expect(after.hash).toBe(original.hash);
    });

    it("still hashes a new secret, next to a key it keeps", async () => {
      const { keys, update } = await streamWithKey();
      const [original] = await keys();
      await update([{ id: "k-kept" }, { id: "k-new", plaintext: "secret-2" }]);
      const after = await keys();
      expect(after.map(k => k.id)).toEqual(["k-kept", "k-new"]);
      expect(after[0].hash).toBe(original.hash);
      expect(after[1].hash).toBeTruthy();
      expect(after[1].hash).not.toBe("secret-2");
    });
  });
  describe("testing a configuration of an unknown type", () => {
    // `type` comes from the URL of /api/{workspaceId}/config/{type}/test. Every other path checks it first; this one used
    // to reach the lookup unchecked, which made a plain Error (or, for an inherited name, a TypeError) a generic 500.
    const debug = () => new DebugService({ prisma: deps().prisma });

    it.each(["no-such-type", "constructor", "toString", "__proto__"])("answers 400 for the type %s", async type => {
      const a = await seedWorkspace();
      await expect(
        debug().testConnection(a.user, a.workspace.id, type, { config: { name: "x" } })
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining(`Unknown resource type '${type}'. Known types:`),
      });
    });

    it("still tests a configuration of a real type", async () => {
      const a = await seedWorkspace();
      // a real type passes the lookup and goes on to the bulker's connection test, which MSW answers
      server.use(http.post("http://bulker.test.local/test", () => HttpResponse.json({ ok: true })));
      const result = await debug().testConnection(a.user, a.workspace.id, "stream", { config: { name: "site" } });
      expect(result).toMatchObject({ ok: true });
    });
  });
  describe("creating a configuration object with an id that is taken", () => {
    // The public create endpoint takes the id from the caller and writes it as the primary key. A retry of a create that
    // succeeded hits the unique constraint, which in production used to read as a generic 500: indistinguishable from an
    // outage, when the caller only needs to know the object is already there.
    const taken = "A configuration object with this id already exists";

    it.each([
      ["function", { name: "f", code: "export default async () => {}" }],
      ["domain", { name: "retry-{n}.example.com" }],
      ["stream", { name: "site", domains: [] }],
    ])("answers 409 when a %s is created twice with the same id", async (type, data) => {
      const a = await seedWorkspace();
      const id = `dup${randomId(8).toLowerCase()}`;
      const body = (n: number) => JSON.parse(JSON.stringify(data).replace("{n}", `${n}-${id}`));
      await svc().create(a.user, a.workspace.id, type, { ...body(1), id });
      await expect(svc().create(a.user, a.workspace.id, type, { ...body(2), id })).rejects.toMatchObject({
        status: 409,
        message: taken,
      });
    });

    it("answers 409 for an id used in another workspace, and says nothing about whose it is", async () => {
      const a = await seedWorkspace();
      const b = await seedWorkspace();
      const id = `other${randomId(8).toLowerCase()}`;
      await svc().create(a.user, a.workspace.id, "function", { id, name: "f", code: "x" });
      let error: any;
      await svc()
        .create(b.user, b.workspace.id, "function", { id, name: "g", code: "y" })
        .catch(e => (error = e));
      expect(error).toMatchObject({ status: 409, message: taken });
      expect(JSON.stringify(error.message)).not.toContain(a.workspace.id);
    });
  });
  describe("testing a connection with an id that is not a string", () => {
    // `config` of the test endpoint is `z.any()`, and the id is used to look an existing object up before the body is
    // validated. A number there reached Prisma, which rejects the wrong type with its own error: a generic 500 in
    // production, for a mistake the caller can fix.
    const debug = () => new DebugService({ prisma: deps().prisma });
    const destination = { name: "d", destinationType: "webhook" };

    it.each([
      ["a number", 123],
      ["an array", ["a"]],
      // Prisma would read this as a filter and run it
      ["an object", { contains: "" }],
      ["a boolean", false],
    ])("answers 400 that names the field when the id is %s", async (_kind, id) => {
      const a = await seedWorkspace();
      await expect(
        debug().testConnection(a.user, a.workspace.id, "destination", { config: { id, ...destination } })
      ).rejects.toMatchObject({ status: 400, message: "`id` must be a string" });
    });

    // cloneId is validated by every type's own schema before it is used, so it never reaches the lookup as a non-string
    it.each([123, { not: "x" }])("answers 400 when the cloneId is %j", async cloneId => {
      const a = await seedWorkspace();
      await expect(
        debug().testConnection(a.user, a.workspace.id, "destination", {
          config: { id: "ok", cloneId, ...destination },
        })
      ).rejects.toMatchObject({ status: 400 });
    });

    it("answers 400 for a service-level id that is not a string", async () => {
      const a = await seedWorkspace();
      await expect(
        debug().testConnection(a.user, a.workspace.id, "destination", { id: 123 as any })
      ).rejects.toMatchObject({ status: 400, message: "`id` must be a string" });
    });

    it("still tests a configuration whose id is a string that names nothing", async () => {
      const a = await seedWorkspace();
      server.use(http.post("http://bulker.test.local/test", () => HttpResponse.json({ ok: true })));
      const result = await debug().testConnection(a.user, a.workspace.id, "stream", {
        config: { id: "no-such-object", name: "site" },
      });
      expect(result).toMatchObject({ ok: true });
    });
  });
  describe("testing a connection with no configuration and no id", () => {
    const debug = () => new DebugService({ prisma: deps().prisma });

    it("answers 400 that says what to send", async () => {
      const a = await seedWorkspace();
      await expect(debug().testConnection(a.user, a.workspace.id, "destination", {})).rejects.toMatchObject({
        status: 400,
        message: "either `config` or `id` must be provided",
      });
    });

    it("still answers 404 for an id that does not exist", async () => {
      const a = await seedWorkspace();
      await expect(
        debug().testConnection(a.user, a.workspace.id, "destination", { id: "no-such-id" })
      ).rejects.toMatchObject({ status: 404 });
    });
  });
});
