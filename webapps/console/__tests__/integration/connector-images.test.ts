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
