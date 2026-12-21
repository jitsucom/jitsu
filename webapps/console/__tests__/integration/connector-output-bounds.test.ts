import { describe, expect, it } from "vitest";
import { deps, seedWorkspace } from "./support/harness";
import { SyncService } from "../../lib/server/sync-service";
import { MAX_CONNECTOR_TEXT_BYTES, MAX_LOG_LINE_BYTES } from "../../lib/server/bounded-text";

// Rows written before the sync controller and sidecar bounded connector output on write can hold megabytes.
// Every read path in the sync service returns them bounded, with the text past the cap dropped.

const svc = () => new SyncService({ prisma: deps().prisma, pgPool: deps().pgPool, clickhouse: deps().clickhouse });
const PKG = { package: "airbyte/source-github", version: "1.0.0" };
const MARKER = "MARKER-PAST-THE-CAP";
const huge = (bytes = 1024 * 1024) => "upstream response body ".repeat(Math.ceil(bytes / 23)) + MARKER;
const chTs = (minutesAgo: number) =>
  new Date(Date.now() - minutesAgo * 60_000).toISOString().replace("T", " ").replace("Z", "");

function expectBounded(text: string | undefined | null, max: number) {
  expect(text).toBeTruthy();
  expect(text).not.toContain(MARKER);
  expect(text).toContain("[truncated");
  expect(Buffer.byteLength(text!)).toBeLessThanOrEqual(max + 64);
}

async function seedSync(workspaceId: string) {
  const prisma = deps().prisma;
  const service = await prisma.configurationObject.create({
    data: { workspaceId, type: "service", config: { name: "github source", ...PKG, credentials: { token: "x" } } },
  });
  const destination = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "wh", destinationType: "webhook" } },
  });
  return prisma.configurationObjectLink.create({
    data: { workspaceId, fromId: service.id, toId: destination.id, type: "sync", data: {} },
  });
}

describe("connector output returned by the sync service is bounded", () => {
  it("check result", async () => {
    const { user, workspace } = await seedWorkspace();
    const key = `${workspace.id}_svc_${Date.now()}`;
    await deps().prisma.source_check.create({ data: { ...PKG, key, status: "FAILED", description: huge() } });
    expectBounded((await svc().getSourceCheckResult(user, workspace.id, key)).error, MAX_CONNECTOR_TEXT_BYTES);
  });

  it("keeps a short check error unchanged", async () => {
    const { user, workspace } = await seedWorkspace();
    const key = `${workspace.id}_svc_short_${Date.now()}`;
    await deps().prisma.source_check.create({
      data: { ...PKG, key, status: "FAILED", description: "FAILED: invalid credentials" },
    });
    expect((await svc().getSourceCheckResult(user, workspace.id, key)).error).toBe("FAILED: invalid credentials");
  });

  it("discover failure", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const service = svc();
    const { storageKey } = await (service as any).getServiceWithStorageKey(workspace.id, sync.fromId);
    await deps().prisma.source_catalog.create({
      data: { ...PKG, key: storageKey, status: "FAILED", description: huge(), timestamp: new Date() },
    });
    const res = await service.discoverStreams(user, workspace.id, { serviceId: sync.fromId });
    expect(res.ok).toBe(false);
    expectBounded(res.error, MAX_CONNECTOR_TEXT_BYTES);
  });

  it("spec failure", async () => {
    const { user, workspace } = await seedWorkspace();
    const pkg = { package: "airbyte/source-github", version: `9.9.${Date.now() % 100000}` };
    await deps().prisma.source_spec.create({ data: { ...pkg, error: huge(), timestamp: new Date() } });
    const res = await svc().getConnectorSpec(user, workspace.id, pkg);
    expect(res.ok).toBe(false);
    expectBounded(res.error, MAX_CONNECTOR_TEXT_BYTES);
  });

  it("task error and description in the task list and the latest-task map", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    await deps().prisma.source_task.create({
      data: {
        sync_id: sync.id,
        task_id: `task-${Date.now()}`,
        ...PKG,
        status: "FAILED",
        started_at: new Date(),
        error: huge(),
        description: huge(),
      },
    });
    const list = await svc().listSyncTasks(user, workspace.id, {});
    expect(list.tasks).toHaveLength(1);
    expectBounded(list.tasks[0].error, MAX_CONNECTOR_TEXT_BYTES);
    expectBounded(list.tasks[0].description, MAX_CONNECTOR_TEXT_BYTES);
    const latest = await svc().latestSyncTasks(user, workspace.id, [sync.id]);
    expectBounded(latest.tasks[sync.id].error, MAX_CONNECTOR_TEXT_BYTES);
    expectBounded(latest.tasks[sync.id].description, MAX_CONNECTOR_TEXT_BYTES);
  });

  it("task log lines from ClickHouse and from the Postgres copy", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const row = (taskId: string, timestamp: string | Date) => ({
      task_id: taskId,
      sync_id: sync.id,
      timestamp,
      level: "ERROR",
      logger: "airbyte/source-github",
      message: huge(),
    });
    await deps().clickhouse.insert({
      table: "task_log",
      format: "JSONEachRow",
      clickhouse_settings: { wait_end_of_query: 1 },
      values: [row("task-ch-big", chTs(5))],
    });
    const ch = await svc().getSyncLogs(user, workspace.id, { syncId: sync.id, taskId: "task-ch-big" });
    expect(ch.logs).toHaveLength(1);
    expectBounded(ch.logs[0].message, MAX_LOG_LINE_BYTES);
    await deps().prisma.task_log.create({ data: row("task-pg-big", new Date()) });
    const pg = await svc().getSyncLogs(user, workspace.id, { syncId: sync.id, taskId: "task-pg-big" });
    expect(pg.logs).toHaveLength(1);
    expectBounded(pg.logs[0].message, MAX_LOG_LINE_BYTES);
  });
});
