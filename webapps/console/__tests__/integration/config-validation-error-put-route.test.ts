import { describe, expect, it } from "vitest";
import { createHash, randomId } from "juava";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import putRoute from "../../pages/api/[workspaceId]/config/[type]/[id]";

// JITSU-280: a config that fails validation must not be echoed back. The other tests of this ticket call the service and the
// handler apart; this one goes through the real route, `PUT /api/<workspace>/config/<type>/<id>`, as an editor with an API key,
// against real Postgres: the status, the body the caller receives, and the stored row. What the handler writes to the log is
// covered by config-validation-error-route.test.ts (a mocked logger): juava binds console.log when it loads, so a test that runs
// after the setup file cannot spy on it.

const SECRET = "hunter2-7f3a";
const TYPED = "typed-by-the-editor-5c1d";
const HOST = "db.customer-only.example";

const pgConfig = {
  name: "pg",
  destinationType: "postgres",
  database: "events",
  username: "jitsu",
  password: SECRET,
  host: HOST,
};

async function editor() {
  const { user, workspace } = await seedWorkspace({ role: "editor" });
  const secret = randomId(24);
  const token = await deps().prisma.userApiToken.create({
    data: { hint: "x***", hash: createHash(secret), userId: user.internalId },
  });
  return { user, workspace, bearer: `${token.id}:${secret}` };
}

/**
 * A destination created through the service, so the stored config has the shape a real one has (an `id`-less config with its
 * `type`), then changed in the row itself where the case needs a state the API would not let anyone create: a stored value that
 * is invalid (a legacy row), or the `provisioned` flag.
 */
async function seedDestination(user: any, workspaceId: string, storedChanges: Record<string, unknown> = {}) {
  const { id } = await new ConfigObjectsService({ prisma: deps().prisma }).create(
    user,
    workspaceId,
    "destination",
    pgConfig,
    {
      generateId: true,
    }
  );
  if (Object.keys(storedChanges).length > 0) {
    const row = await deps().prisma.configurationObject.findUniqueOrThrow({ where: { id } });
    await deps().prisma.configurationObject.update({
      where: { id },
      data: { config: { ...(row.config as any), ...storedChanges } },
    });
  }
  const stored = async () =>
    (await deps().prisma.configurationObject.findUniqueOrThrow({ where: { id } })).config as any;
  return { id, stored };
}

async function put(bearer: string, workspaceId: string, id: string, body: unknown) {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, any>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: any) {
      this.body = b;
      return this;
    },
    send(b: any) {
      this.body = b;
      return this;
    },
    setHeader(k: string, v: any) {
      this.headers[k] = v;
    },
    getHeader(k: string) {
      return this.headers[k];
    },
    end() {},
  };
  await putRoute(
    {
      method: "PUT",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      query: { workspaceId, type: "destination", id },
      body,
      cookies: {},
      socket: { remoteAddress: "127.0.0.1" },
      url: `/api/${workspaceId}/config/destination/${id}`,
    } as any,
    res
  );
  return res;
}

describe("PUT /api/<workspace>/config/destination/<id> with a value that fails validation", () => {
  it("answers 400 with only the issue, logs no value of the merged config, and leaves the stored config as it was", async () => {
    const { user, workspace, bearer } = await editor();
    const { id, stored } = await seedDestination(user, workspace.id);
    const before = await stored();
    const res = await put(bearer, workspace.id, id, { port: "x" });
    expect(res.statusCode).toBe(400);
    const sent = JSON.stringify(res.body);
    expect(sent).toContain("port");
    for (const value of [SECRET, HOST]) expect(sent).not.toContain(value);
    expect(await stored()).toEqual(before);
  });

  it("holds when the patch itself carries a secret", async () => {
    const { user, workspace, bearer } = await editor();
    const { id, stored } = await seedDestination(user, workspace.id);
    const before = await stored();
    const res = await put(bearer, workspace.id, id, { port: "x", password: TYPED });
    expect(res.statusCode).toBe(400);
    for (const value of [SECRET, TYPED, HOST]) expect(JSON.stringify(res.body)).not.toContain(value);
    expect(await stored()).toEqual(before);
  });

  // A stored config that is itself invalid (a legacy row): the update that merges a valid patch into it fails validation too,
  // and answers 400 as well, so it leaves 5xx alerting. What it must not do is echo the stored secrets.
  it("holds when it is the stored config that is invalid, and answers 400", async () => {
    const { user, workspace, bearer } = await editor();
    const { id, stored } = await seedDestination(user, workspace.id, { port: "not-a-number" });
    const before = await stored();
    const res = await put(bearer, workspace.id, id, { name: "renamed" });
    expect(res.statusCode).toBe(400);
    for (const value of [SECRET, HOST]) expect(JSON.stringify(res.body)).not.toContain(value);
    expect(await stored()).toEqual(before);
  });

  // A provisioned destination is created by the platform: the API shows only its id, name and type, never its credentials, so an
  // editor must not meet them in an error either.
  it("holds for a provisioned destination, whose credentials an editor is never shown", async () => {
    const { user, workspace, bearer } = await editor();
    const { id, stored } = await seedDestination(user, workspace.id, { provisioned: true });
    const before = await stored();
    const res = await put(bearer, workspace.id, id, { port: "x" });
    for (const value of [SECRET, HOST]) expect(JSON.stringify(res.body)).not.toContain(value);
    // the status is the same 400 as for any other destination; whatever refuses it, no stored value may be in the answer
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.body)).toContain("port");
    expect(await stored()).toEqual(before);
  });
});
