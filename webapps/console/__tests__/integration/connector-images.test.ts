import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { deps, seedWorkspace } from "./support/harness";
import { server } from "./support/msw";
import { ConfigObjectsService } from "../../lib/server/config-objects-service";
import { SyncService } from "../../lib/server/sync-service";

const custom = { name: "Custom", package: "example.org/team/source-test", version: "1.0.0" };
const source = { ...custom, package: "airbyte/source-github", credentials: {} };

describe("Cloud connector images", () => {
  beforeEach(() => {
    vi.stubEnv("EE_CONNECTION", "http://ee.test.local/");
    vi.stubEnv("SYNC_ALLOWED_IMAGE_PREFIXES", "airbyte/,jitsucom/,gcr.io/linear-public-registry/linear-airbyte-source");
    vi.stubEnv("EE_API_SERVICE_TOKEN", "test-service-token");
    server.use(
      http.get("http://ee.test.local/api/billing/settings", () =>
        HttpResponse.json({ ok: true, subscriptionStatus: { planId: "business" } })
      )
    );
  });

  it("blocks registration and updates of custom images, including allowed repositories", async () => {
    const { user, workspace } = await seedWorkspace();
    const config = new ConfigObjectsService(deps());
    await expect(config.create(user, workspace.id, "custom-image", source, { generateId: true })).rejects.toMatchObject(
      {
        status: 403,
      }
    );
    const { id } = await deps().prisma.configurationObject.create({
      data: { workspaceId: workspace.id, type: "custom-image", config: { ...custom, type: "custom-image" } },
    });
    await expect(config.update(user, workspace.id, "custom-image", id, { version: "2" })).rejects.toMatchObject({
      status: 403,
    });
  });

  it("validates the resulting service image on create and update", async () => {
    const { user, workspace } = await seedWorkspace();
    const config = new ConfigObjectsService(deps());
    await expect(
      config.create(user, workspace.id, "service", { ...custom, credentials: {} }, { generateId: true })
    ).rejects.toMatchObject({ status: 403 });
    const { id } = await config.create(user, workspace.id, "service", source, { generateId: true });
    await expect(config.update(user, workspace.id, "service", id, { package: custom.package })).rejects.toMatchObject({
      status: 403,
    });
    expect((await deps().prisma.configurationObject.findUniqueOrThrow({ where: { id } })).config).toMatchObject(source);
  });

  it("checks both source modes, spec and discovery before contacting syncctl", async () => {
    const { user, workspace } = await seedWorkspace();
    const workspaceId = workspace.id;
    const syncs = new SyncService(deps());
    const config = { ...custom, credentials: {} };
    const { id: serviceId } = await deps().prisma.configurationObject.create({
      data: { workspaceId, type: "service", config },
    });
    const storageKey = `${workspaceId}_check`;
    const dispatch = vi.fn(() => HttpResponse.json({ ok: true }));
    server.use(http.all("http://syncctl.test.local/*", dispatch));
    await expect(syncs.triggerSourceCheck(user, workspaceId, { serviceId })).rejects.toMatchObject({ status: 403 });
    await expect(syncs.discoverStreams(user, workspaceId, { serviceId, force: true })).rejects.toMatchObject({
      status: 403,
    });
    await expect(syncs.getConnectorSpec(user, workspaceId, { ...custom, force: true })).rejects.toMatchObject({
      status: 403,
    });
    for (const image of [
      custom,
      { ...source, package: "airbyte-other/source-github" },
      { ...source, package: "gcr.io/linear-public-registry/linear-airbyte-source-other" },
      { ...source, version: "invalid/tag" },
    ]) {
      await expect(syncs.triggerSourceCheck(user, workspaceId, { config: image, storageKey })).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
    for (const pkg of [
      source.package,
      "jitsucom/source-attio",
      "gcr.io/linear-public-registry/linear-airbyte-source",
    ]) {
      await expect(
        syncs.triggerSourceCheck(user, workspaceId, { config: { ...source, package: pkg }, storageKey })
      ).resolves.toMatchObject({ pending: true });
    }
    expect(dispatch).toHaveBeenCalledTimes(3);
  });
});

it("preserves custom images on self-hosted installations without EE", async () => {
  const { user, workspace } = await seedWorkspace();
  const config = new ConfigObjectsService(deps());
  await expect(config.create(user, workspace.id, "custom-image", custom, { generateId: true })).resolves.toHaveProperty(
    "id"
  );
});

it("rejects denied checks and runs before dispatch, task cancellation or state reset", async () => {
  vi.stubEnv("SYNC_ALLOWED_IMAGE_PREFIXES", "airbyte/, jitsucom/");
  vi.stubEnv("SYNC_DENIED_IMAGES", "jitsucom/source-attio, INDEX.DOCKER.IO/airbyte/source-file ");
  const { user, workspace } = await seedWorkspace();
  const workspaceId = workspace.id;
  const { prisma } = deps();
  const syncs = new SyncService(deps());
  const config = { ...source, package: "airbyte/source-file" };
  const service = await prisma.configurationObject.create({ data: { workspaceId, type: "service", config } });
  const dest = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "wh", destinationType: "clickhouse" } },
  });
  const link = { type: "sync", fromId: service.id, toId: dest.id };
  const req = { headers: { host: "console.test.local" } } as any;
  const dispatch = vi.fn(() => HttpResponse.json({ ok: true }));
  server.use(http.all("http://syncctl.test.local/*", dispatch));
  await expect(
    new ConfigObjectsService(deps()).upsertLink(user, workspaceId, link, { runSync: true, req })
  ).rejects.toMatchObject({ status: 403 });
  expect(await prisma.configurationObjectLink.count({ where: { workspaceId } })).toBe(0);
  const { id: syncId } = await prisma.configurationObjectLink.create({ data: { workspaceId, ...link } });
  await prisma.source_state.create({ data: { sync_id: syncId, stream: "users", state: { cursor: "keep" } } });
  await prisma.source_task.create({
    data: { sync_id: syncId, task_id: syncId, package: config.package, version: config.version, status: "RUNNING" },
  });
  await expect(syncs.triggerSourceCheck(user, workspaceId, { serviceId: service.id })).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    syncs.triggerSourceCheck(user, workspaceId, {
      config: { ...config, package: "docker.io/airbyte/source-file" },
      storageKey: workspaceId + "_new",
    })
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    syncs.runSync(user, workspaceId, { syncId, fullSync: true, ignoreRunning: true }, req)
  ).rejects.toMatchObject({ status: 403 });
  expect(dispatch).not.toHaveBeenCalled();
  expect(await prisma.source_state.count({ where: { sync_id: syncId } })).toBe(1);
  expect(await prisma.source_task.findUnique({ where: { task_id: syncId } })).toMatchObject({ status: "RUNNING" });
});

it("filters the merged catalog in every mode and removes denied custom entries from the picker", async () => {
  vi.stubEnv("SYNC_ALLOWED_IMAGE_PREFIXES", "airbyte/,jitsucom/,gcr.io/linear-public-registry/linear-airbyte-source");
  vi.stubEnv(
    "SYNC_DENIED_IMAGES",
    "airbyte/source-file,jitsucom/source-attio,gcr.io/linear-public-registry/linear-airbyte-source"
  );
  const { user, workspace } = await seedWorkspace();
  const denied = "airbyte/source-file";
  const sibling = "airbyte/source-file-other";
  const { prisma } = deps();
  await prisma.connectorPackage.createMany({
    data: [denied, sibling].map(packageId => ({ packageId, meta: { name: packageId } })),
  });
  await prisma.configurationObject.create({
    data: { workspaceId: workspace.id, type: "custom-image", config: { ...custom, package: denied } },
  });
  expect(await new ConfigObjectsService(deps()).list(user, workspace.id, "custom-image")).toEqual([]);
  const handler = (await import("../../pages/api/sources")).default;
  for (const mode of ["full", "meta", "icons-only"]) {
    const res: any = {
      setHeader: vi.fn(),
      getHeader: vi.fn(),
      status(c: number) {
        this.statusCode = c;
        return this;
      },
      json(body: any) {
        this.body = body;
      },
    };
    await handler({ method: "GET", url: "/api/sources", headers: {}, query: { mode }, socket: {} } as any, res);
    const packages = res.body.sources.map(s => s.packageId);
    expect(packages).toContain(sibling);
    expect(packages).toContain("jitsucom/source-firebase");
    expect(packages).not.toContain(denied);
    expect(packages).not.toContain("jitsucom/source-attio");
    expect(packages).not.toContain("gcr.io/linear-public-registry/linear-airbyte-source");
  }
});

it("requires a grant on Cloud and enforces a standalone deny list without EE", async () => {
  const { user, workspace } = await seedWorkspace();
  const syncs = new SyncService(deps());
  const dispatch = vi.fn(() => HttpResponse.json({ ok: true }));
  server.use(http.get("http://syncctl.test.local/spec", dispatch));
  const spec = (pkg: string) =>
    syncs.getConnectorSpec(user, workspace.id, { package: pkg, version: "latest", force: true });

  vi.stubEnv("EE_CONNECTION", "http://ee.test.local/");
  vi.stubEnv("EE_API_SERVICE_TOKEN", "test-service-token");
  server.use(
    http.get("http://ee.test.local/api/billing/settings", () =>
      HttpResponse.json({ ok: true, subscriptionStatus: { planId: "starter" } })
    )
  );
  await expect(spec(source.package)).rejects.toMatchObject({ status: 403 });
  vi.stubEnv("SYNC_ALLOWED_IMAGE_PREFIXES", "registry.example:5000/team/, docker.io/other/, alpine");
  await expect(spec("docker.io/library/alpine")).resolves.toMatchObject({ pending: true });
  await expect(spec(source.package)).rejects.toMatchObject({ status: 403 });
  await expect(spec("registry.example:5000/team/source-a")).resolves.toMatchObject({ pending: true });
  await expect(spec("other/source-a")).resolves.toMatchObject({ pending: true });

  vi.stubEnv("EE_CONNECTION", "");
  vi.stubEnv("SYNC_ALLOWED_IMAGE_PREFIXES", "");
  vi.stubEnv("SYNC_DENIED_IMAGES", "airbyte/source-github:1.0.0");
  await expect(spec("index.docker.io/airbyte/source-github")).rejects.toMatchObject({ status: 403 });
  await expect(spec(custom.package)).resolves.toMatchObject({ pending: true });
  expect(dispatch).toHaveBeenCalledTimes(4);
});
