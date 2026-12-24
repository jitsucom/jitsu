import { FunctionsConnectionOptions } from "../../lib/schema/destinations";
import { beforeEach, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "./support/msw";
import { deps, seedWorkspace } from "./support/harness";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { DebugService } from "../../lib/server/debug-service";
import { SyncService } from "../../lib/server/sync-service";
import { checkQuota } from "../../lib/server/sync";

const plan = (
  planId: string,
  flags: { functionsEnabled?: boolean; syncsEnabled?: boolean; maximumSyncFrequency?: number } = {}
) =>
  server.use(
    http.get("http://ee.test.local/api/billing/settings", () =>
      HttpResponse.json({ ok: true, subscriptionStatus: { planId, ...flags } })
    )
  );

beforeEach(() => {
  vi.stubEnv("EE_CONNECTION", "http://ee.test.local/");
  vi.stubEnv("EE_API_SERVICE_TOKEN", "test-service-token");
  vi.stubEnv("SYNC_ALLOWED_IMAGE_PREFIXES", "airbyte/");
  plan("free");
});

const denied = { status: 403, message: expect.stringContaining("paid plan") };

it("blocks Free writes and interactive execution, including inline drafts", async () => {
  const {
    user,
    workspace: { id },
  } = await seedWorkspace();
  const config = new ConfigObjectsService(deps());
  const debug = new DebugService(deps());
  for (const type of ["service", "function"]) {
    await expect(config.create(user, id, type, { name: "new" }, { generateId: true })).rejects.toMatchObject(denied);
    const existing = await deps().prisma.configurationObject.create({
      data: { workspaceId: id, type, config: { name: "original" } },
    });
    await expect(config.update(user, id, type, existing.id, { name: "changed" })).rejects.toMatchObject(denied);
  }
  for (const code of [undefined, "return event"]) {
    await expect(debug.runFunction(user, id, { functionId: "f", event: {}, code })).rejects.toMatchObject(denied);
  }
  await expect(
    debug.runProfileBuilder(user, id, { profileBuilderId: "p", events: [], code: "return {}" })
  ).rejects.toMatchObject(denied);
});

it("allows unrelated edits after downgrade while rejecting new Function attachments", async () => {
  const {
    user,
    workspace: { id: workspaceId },
  } = await seedWorkspace();
  const config = new ConfigObjectsService(deps());
  const prisma = deps().prisma;
  const stream = await prisma.configurationObject.create({
    data: { workspaceId, type: "stream", config: { name: "site" } },
  });
  const dest = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "d", destinationType: "webhook" } },
  });
  const fn = { functionId: "udf.abc", enabled: true, metadata: { version: 2 } };
  const body = { fromId: stream.id, toId: dest.id, type: "push", data: { functions: [fn] } };
  await expect(config.upsertLink(user, workspaceId, body)).rejects.toMatchObject(denied);
  plan("starter");
  const { id } = await config.upsertLink(user, workspaceId, body);
  plan("free");
  const parsed = FunctionsConnectionOptions.parse(body.data);
  await config.upsertLink(user, workspaceId, { ...body, id, data: { ...parsed, disabled: false } });
  await expect(config.updateLink(user, workspaceId, id, { data: { functions: [fn, fn] } })).rejects.toMatchObject(
    denied
  );
  const row = await prisma.configurationObjectLink.findUniqueOrThrow({ where: { id } });
  expect(row.data).toEqual({ functions: [fn], disabled: false });
  await config.updateLink(user, workspaceId, id, { data: { functions: [] } });
  await expect(config.updateLink(user, workspaceId, id, { data: { functions: [fn] } })).rejects.toMatchObject(denied);
});

it("denies Free source operations and Sync writes before starting work", async () => {
  const { user, workspace } = await seedWorkspace();
  const workspaceId = workspace.id;
  const sync = new SyncService(deps());
  const config = new ConfigObjectsService(deps());
  const prisma = deps().prisma;
  const source = await prisma.configurationObject.create({
    data: { workspaceId, type: "service", config: { name: "source" } },
  });
  const dest = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "d" } },
  });
  const link = { workspaceId, type: "sync", fromId: source.id, toId: dest.id };
  await expect(config.upsertLink(user, workspaceId, link)).rejects.toMatchObject(denied);
  const { id } = await prisma.configurationObjectLink.create({ data: link });
  await expect(config.updateLink(user, workspaceId, id, { data: {} })).rejects.toMatchObject(denied);
  await expect(sync.triggerSourceCheck(user, workspaceId, { serviceId: source.id })).rejects.toMatchObject(denied);
  await expect(
    sync.triggerSourceCheck(user, workspace.slug!, { config: { package: "airbyte/source-github" } })
  ).rejects.toMatchObject(denied);
  await expect(sync.discoverStreams(user, workspaceId, { serviceId: source.id })).rejects.toMatchObject(denied);
  await expect(
    sync.getConnectorSpec(user, workspaceId, { package: "airbyte/source-github", version: "1" })
  ).rejects.toMatchObject(denied);
  await expect(sync.resetSyncState(user, workspaceId, { syncId: id })).rejects.toMatchObject(denied);
});

it("propagates explicit denials for manual and scheduled runs and records the skipped task", async () => {
  const {
    user,
    workspace: { id: workspaceId },
  } = await seedWorkspace();
  server.use(
    http.get("http://ee.test.local/api/quotas/sync", () =>
      HttpResponse.json({ ok: false, error: "Syncs require a paid plan." })
    )
  );
  const opts = {
    workspaceId,
    req: { headers: {} } as any,
    syncId: "sync1",
    package: "airbyte/source-github",
    version: "1",
    startedBy: {},
    taskId: "denied-sync",
  };
  for (const trigger of ["manual", "scheduled"] as const) {
    expect(await checkQuota({ ...opts, trigger, user: trigger === "manual" ? user : undefined })).toMatchObject({
      ok: false,
      error: expect.stringContaining("paid plan"),
    });
  }
  expect(await deps().prisma.source_task.findUnique({ where: { task_id: opts.taskId } })).toMatchObject({
    status: "SKIPPED",
  });
});

it("rejects a Free manual rerun before cancelling any running task", async () => {
  const {
    user,
    workspace: { id: workspaceId },
  } = await seedWorkspace();
  const prisma = deps().prisma;
  const pkg = { package: "airbyte/source-github", version: "1" };
  const src = await prisma.configurationObject.create({ data: { workspaceId, type: "service", config: pkg } });
  const dst = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "d" } },
  });
  const { id: syncId } = await prisma.configurationObjectLink.create({
    data: { workspaceId, type: "sync", fromId: src.id, toId: dst.id },
  });
  const task = await prisma.source_task.create({
    data: {
      ...pkg,
      sync_id: syncId,
      task_id: "already-running",
      status: "RUNNING",
      started_at: new Date(),
      updated_at: new Date(),
    },
  });
  server.use(
    http.get("http://ee.test.local/api/quotas/sync", () =>
      HttpResponse.json({ ok: false, error: "Syncs require a paid plan." })
    )
  );
  const sync = new SyncService(deps());
  const result = await sync.runSync(user, workspaceId, { syncId, ignoreRunning: true, fullSync: true }, {
    headers: { host: "console.test.local" },
  } as any);
  expect(result).toMatchObject({ ok: false, errorType: "quota_exceeded" });
  expect(await prisma.source_task.findUnique({ where: { task_id: task.task_id } })).toMatchObject({
    status: "RUNNING",
  });
});

it("uses the verified Firebase session for browser requests without a service token", async () => {
  const {
    user,
    workspace: { id },
  } = await seedWorkspace();
  vi.stubEnv("EE_API_SERVICE_TOKEN", undefined);
  const browser = { ...user, authType: "firebase" as const };
  const req = { cookies: { "jitsu-auth": "test-session" } } as any;
  server.use(
    http.get("http://ee.test.local/api/billing/settings", ({ request }) => {
      if (request.headers.get("x-fb-auth") !== "test-session") return new HttpResponse(null, { status: 401 });
      return HttpResponse.json({ ok: true, subscriptionStatus: { planId: "free" } });
    })
  );
  const sync = new SyncService(deps());
  const debug = new DebugService(deps());
  await expect(
    sync.getConnectorSpec(browser, id, { package: "airbyte/source-github", version: "1" }, req)
  ).rejects.toMatchObject(denied);
  await expect(sync.triggerSourceCheck(browser, id, { serviceId: "s" }, req)).rejects.toMatchObject(denied);
  await expect(sync.discoverStreams(browser, id, { serviceId: "s" }, req)).rejects.toMatchObject(denied);
  await expect(sync.resetSyncState(browser, id, { syncId: "s" }, req)).rejects.toMatchObject(denied);
  await expect(sync.setSyncState(browser, id, { syncId: "s", stream: "x", state: {} }, req)).rejects.toMatchObject(
    denied
  );
  await expect(debug.runFunction(browser, id, { functionId: "f", event: {} }, req)).rejects.toMatchObject(denied);
  await expect(debug.runProfileBuilder(browser, id, { profileBuilderId: "p", events: [] }, req)).rejects.toMatchObject(
    denied
  );
});

it("allows one Free feature at a time and checks paid denials on existing objects", async () => {
  const {
    user,
    workspace: { id },
  } = await seedWorkspace();
  const config = new ConfigObjectsService(deps());
  // Only the internal address has a billing handler. Public access is unavailable.
  vi.stubEnv("EE_CONNECTION_INTERNAL", "http://ee.test.local/");
  vi.stubEnv("EE_CONNECTION", "https://public-billing.example.com/");
  const fn = { name: "Map", code: "export default event => event" };
  const service = { name: "GitHub", package: "airbyte/source-github", version: "1", credentials: {} };
  const generate = { generateId: true };

  plan("free", { functionsEnabled: true });
  const saved = await config.create(user, id, "function", fn, generate);
  await expect(config.create(user, id, "service", service, generate)).rejects.toMatchObject(denied);

  plan("free", { syncsEnabled: true });
  const source = await config.create(user, id, "service", service, generate);
  await expect(config.update(user, id, "function", saved.id, fn)).rejects.toMatchObject(denied);

  plan("starter", { syncsEnabled: false });
  await expect(config.update(user, id, "service", source.id, service)).rejects.toMatchObject({
    status: 403,
    message: "Syncs are disabled for this workspace.",
  });
  await config.update(user, id, "function", saved.id, { name: "Updated" });

  plan("$custom", { functionsEnabled: false });
  await expect(
    new DebugService(deps()).runFunction(user, id, { functionId: saved.id, event: {} })
  ).rejects.toMatchObject({ status: 403, message: "Functions are disabled for this workspace." });
  await config.update(user, id, "service", source.id, { name: "Updated" });
});

it("enforces an explicit Sync grant's minimum interval on create, upsert and patch", async () => {
  const {
    user,
    workspace: { id: workspaceId },
  } = await seedWorkspace();
  plan("free", { syncsEnabled: true, maximumSyncFrequency: 60 });
  const { prisma } = deps();
  const object = (type: string) =>
    prisma.configurationObject.create({ data: { workspaceId, type, config: { name: type } } });
  const source = await object("service");
  const dest = await object("destination");
  const config = new ConfigObjectsService(deps());
  const link = { type: "sync", fromId: source.id, toId: dest.id };
  const data = (schedule: string) => ({ streams: {}, schedule });
  const tooFast = { status: 400, message: expect.stringContaining("60 minutes") };
  await expect(config.upsertLink(user, workspaceId, { ...link, data: data("* * * * *") })).rejects.toMatchObject(
    tooFast
  );
  const { id } = await config.upsertLink(user, workspaceId, { ...link, data: data("@hourly") });
  await expect(config.upsertLink(user, workspaceId, { ...link, id, data: data("0,40 * * * *") })).rejects.toMatchObject(
    tooFast
  );
  await expect(config.updateLink(user, workspaceId, id, { data: data("*/15 * * * *") })).rejects.toMatchObject(tooFast);
  expect((await prisma.configurationObjectLink.findUniqueOrThrow({ where: { id } })).data).toEqual(data("@hourly"));
  plan("starter", { maximumSyncFrequency: 180 });
  await expect(config.updateLink(user, workspaceId, id, { data: data("0 1,23 * * *") })).rejects.toMatchObject({
    status: 400,
  });
  const malformed = data("0 0,*/12-18 * * *");
  const invalidStep = { status: 400, message: expect.stringContaining("positive integers") };
  await expect(config.upsertLink(user, workspaceId, { ...link, id, data: malformed })).rejects.toMatchObject(
    invalidStep
  );
  await expect(config.updateLink(user, workspaceId, id, { data: malformed })).rejects.toMatchObject(invalidStep);
  await config.updateLink(user, workspaceId, id, { data: data("0 */9223372036854775807 * * *") });
  await expect(
    config.updateLink(user, workspaceId, id, { data: data("0 */9223372036854775808 * * *") })
  ).rejects.toMatchObject(invalidStep);
  await config.updateLink(user, workspaceId, id, { data: data("0 0,*/12 * * *") });
  await config.updateLink(user, workspaceId, id, { data: data("0,0 0,*/12 * * *") });
  await expect(config.updateLink(user, workspaceId, id, { data: data("0,*/30 0,*/12 * * *") })).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining("180 minutes"),
  });
  for (const days of ["*", "*/1", "?/1"]) {
    await config.updateLink(user, workspaceId, id, { data: data(`0 1,23 ${days} * MON`) });
  }
  for (const weekdays of ["0,*/1", "*/1,1", "1,?"]) {
    await config.updateLink(user, workspaceId, id, { data: data(`0 1,23 1 * ${weekdays}`) });
  }
  for (const weekdays of ["1/2", "MON/2", "6/1"]) {
    await config.updateLink(user, workspaceId, id, { data: data(`0 1,23 * * ${weekdays}`) });
  }
  await expect(config.updateLink(user, workspaceId, id, { data: data("0 1,23 * * 1/2,0") })).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining("180 minutes"),
  });
  await config.updateLink(user, workspaceId, id, { data: data("") });
});

it.each(["upsert", "patch"])("rejects a stale %s after another editor detaches a Function", async method => {
  const {
    user,
    workspace: { id: workspaceId },
  } = await seedWorkspace();
  const { prisma } = deps();
  const stream = await prisma.configurationObject.create({
    data: { workspaceId, type: "stream", config: { name: "site" } },
  });
  const dest = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "hook", destinationType: "webhook" } },
  });
  const data = { functions: [{ functionId: "udf.abc" }] };
  const link = { type: "push", workspaceId, fromId: stream.id, toId: dest.id, data };
  const { id } = await prisma.configurationObjectLink.create({ data: link });
  // Interleave a detach after the initial read but before the guarded UPDATE.
  const racingClient = prisma.$extends({
    query: {
      configurationObjectLink: {
        async findFirst({ args, query }) {
          const snapshot = await query(args);
          await prisma.configurationObjectLink.update({ where: { id }, data: { data: { functions: [] } } });
          return snapshot;
        },
      },
    },
  });
  const config = new ConfigObjectsService({ ...deps(), prisma: racingClient as typeof prisma });
  const edit = { data: { ...data, disabled: true } };
  await expect(
    method === "upsert"
      ? config.upsertLink(user, workspaceId, { ...link, id, ...edit })
      : config.updateLink(user, workspaceId, id, edit)
  ).rejects.toMatchObject({ status: 409 });
  expect((await prisma.configurationObjectLink.findUniqueOrThrow({ where: { id } })).data).toEqual({ functions: [] });
});
