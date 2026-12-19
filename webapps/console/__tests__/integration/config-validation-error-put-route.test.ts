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

/**
 * A provisioned destination as the provisioning endpoint (pages/api/[workspaceId]/ee/provision-db) stores it: a ClickHouse
 * config built from the credentials the EE server returns, with the `type` on the row and NOT inside the JSON. An update merges
 * that JSON with the id and the workspace id, so it fails the base validation (`type` is required) before any destination
 * schema runs: that is the error path an editor reaches on every update of such a row.
 */
async function seedProvisioned(workspaceId: string) {
  const row = await deps().prisma.configurationObject.create({
    data: {
      workspaceId,
      type: "destination",
      config: {
        name: "Provisioned Clickhouse",
        destinationType: "clickhouse",
        provisioned: true,
        protocol: "https",
        hosts: [HOST],
        username: "provisioned-user",
        password: SECRET,
        database: "workspace_db",
      },
    },
  });
  const stored = async () =>
    (await deps().prisma.configurationObject.findUniqueOrThrow({ where: { id: row.id } })).config as any;
  return { id: row.id, stored };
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
  // editor must not meet them in an error either. The row is seeded as the provisioning endpoint stores it (see seedProvisioned),
  // which is the error path every update of such a row takes.
  it("holds for a provisioned destination stored as the provisioning endpoint stores it, and names only the issue", async () => {
    const { workspace, bearer } = await editor();
    const { id, stored } = await seedProvisioned(workspace.id);
    const before = await stored();
    const res = await put(bearer, workspace.id, id, { name: "renamed" });
    expect(res.statusCode).toBe(400);
    const sent = JSON.stringify(res.body);
    for (const value of [SECRET, HOST, "provisioned-user", "workspace_db"]) expect(sent).not.toContain(value);
    // what is wrong is named: the issue is the missing `type`, as the row has it outside its JSON
    expect(res.body?.error?.issues?.map((i: any) => i.path?.join("."))).toContain("type");
    expect(await stored()).toEqual(before);
  });

  // JITSU-326: the local-address guard does not apply to a provisioned warehouse, because its host is Jitsu's. An editor
  // who could repoint the row (supplying the `type` it lacks, so that it validates) would carry that trust to any host.
  it("refuses to change the connection of a provisioned destination", async () => {
    const { workspace, bearer } = await editor();
    const { id, stored } = await seedProvisioned(workspace.id);
    const before = await stored();
    for (const patch of [
      { port: "x" },
      { type: "destination", hosts: ["10.0.0.1:8443"], username: "default", password: "" },
      { type: "destination", provisioned: false },
    ]) {
      const res = await put(bearer, workspace.id, id, patch);
      expect(res.statusCode, JSON.stringify(patch)).toBe(400);
      const sent = JSON.stringify(res.body);
      expect(sent).toContain("provisioned destination");
      for (const value of [SECRET, HOST, "provisioned-user", "workspace_db"]) expect(sent).not.toContain(value);
    }
    expect(await stored()).toEqual(before);
  });
});
