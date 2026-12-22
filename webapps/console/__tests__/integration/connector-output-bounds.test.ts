import { describe, expect, it } from "vitest";
import { deps, seedWorkspace } from "./support/harness";
import { SyncService } from "../../lib/server/sync-service";
import {
  boundText,
  MAX_ALERT_TEXT_BYTES,
  MAX_CONNECTOR_TEXT_BYTES,
  MAX_LOG_LEVEL_BYTES,
  MAX_LOG_LINE_BYTES,
} from "../../lib/server/bounded-text";
import { batchIncidentDetails, fillNotificationProps, partialSyncAlert } from "../../pages/api/admin/notifications";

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
  expect(Buffer.byteLength(text!)).toBeLessThanOrEqual(max);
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

  it("task error, and each stream error inside the statistics JSON, in the task list and latest-task map", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const stats: Record<string, any> = {};
    for (let i = 0; i < 60; i++) stats[`stream_${i}`] = { events: i, bytes: i * 10, status: "SUCCESS" };
    stats.stream_0 = { events: 0, bytes: 0, status: "FAILED", error: huge() };
    const statsJson = JSON.stringify(stats);
    await deps().prisma.source_task.create({
      data: {
        sync_id: sync.id,
        task_id: `task-${Date.now()}`,
        ...PKG,
        status: "PARTIAL",
        started_at: new Date(),
        error: huge(),
        description: statsJson,
      },
    });
    const check = (task: any) => {
      expectBounded(task.error, MAX_CONNECTOR_TEXT_BYTES);
      const stats = JSON.parse(task.description);
      expect(Object.keys(stats)).toHaveLength(60);
      expect(stats.stream_5).toEqual({ events: 5, bytes: 50, status: "SUCCESS" });
      expectBounded(stats.stream_0.error, MAX_CONNECTOR_TEXT_BYTES);
    };
    const list = await svc().listSyncTasks(user, workspace.id, {});
    expect(list.tasks).toHaveLength(1);
    check(list.tasks[0]);
    const latest = await svc().latestSyncTasks(user, workspace.id, [sync.id]);
    check(latest.tasks[sync.id]);
  });

  it("task log lines from ClickHouse and from the Postgres copy", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const row = (taskId: string, timestamp: string | Date) => ({
      task_id: taskId,
      sync_id: sync.id,
      timestamp,
      level: huge(),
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
    expect(ch.logs[0].level).not.toContain(MARKER);
    expect(Buffer.byteLength(ch.logs[0].level)).toBeLessThanOrEqual(MAX_LOG_LEVEL_BYTES);
    await deps().prisma.task_log.create({ data: row("task-pg-big", new Date()) });
    const pg = await svc().getSyncLogs(user, workspace.id, { syncId: sync.id, taskId: "task-pg-big" });
    expect(pg.logs).toHaveLength(1);
    expectBounded(pg.logs[0].message, MAX_LOG_LINE_BYTES);
    expect(pg.logs[0].level).not.toContain(MARKER);
    expect(Buffer.byteLength(pg.logs[0].level)).toBeLessThanOrEqual(MAX_LOG_LEVEL_BYTES);
  });
});

describe("sync failure alerts", () => {
  const entity = {
    type: "sync",
    actorId: "sync-1",
    slug: "ws",
    workspaceName: "WS",
    fromName: "src",
    toName: "dst",
  } as any;
  const channel = { name: "alerts", recurringAlertsPeriodHours: 24 } as any;
  const status = (description: string) =>
    ({ status: "FAILED", description, timestamp: new Date(), startedAt: new Date(), queueSize: 0 } as any);

  it("renders when the stored metadata parses to null", () => {
    const props: any = fillNotificationProps(channel, entity, [status("_j:null")], "https://example.test");
    expect(props.status).toBe("FAILED");
  });

  it("bounds the error text an alert carries", () => {
    // The last status carries the alert metadata.
    const props: any = fillNotificationProps(
      channel,
      entity,
      [status(huge()), status(`_j:${JSON.stringify({ description: huge(), incidentDetails: huge() })}`)],
      "https://example.test"
    );
    // Alert payload fields are composed text, bounded at the alert limit (rows stored before the budget may be huge).
    expectBounded(props.description, MAX_ALERT_TEXT_BYTES);
    expectBounded(props.incidentDetails, MAX_ALERT_TEXT_BYTES);
    // Without metadata, the details are built from each status's own (bounded) description.
    const plain: any = fillNotificationProps(channel, entity, [status(huge()), status(huge())], "https://example.test");
    expectBounded(plain.incidentDetails, (MAX_CONNECTOR_TEXT_BYTES + 100) * 2);
  });

  it("keeps the connector error in a partial-sync alert with many failed streams", () => {
    const failed = Array.from({ length: 300 }, (_, i) => `a_fairly_long_stream_name_number_${i}`);
    const alert = partialSyncAlert(failed, 10, "invalid credentials");
    expect(alert.streamsFailed).toBe("300 of 310");
    expect(alert.description).toContain("invalid credentials");
    expect(alert.description).toContain("and 280 more");
    const props: any = fillNotificationProps(
      channel,
      entity,
      [status(`_j:${JSON.stringify(alert)}`)],
      "https://example.test"
    );
    expect(props.description).toContain("invalid credentials");
  });

  it("never copies a raw connector error into a partial-sync alert", () => {
    const alert = partialSyncAlert(["users"], 0, huge());
    expectBounded(alert.description, MAX_CONNECTOR_TEXT_BYTES + 200);
  });

  it("budgets each part of a partial-sync alert, so nothing is cut again", () => {
    const failed = Array.from({ length: 300 }, (_, i) => `${"s".repeat(300)}_${i}`);
    const error = huge();
    const alert = partialSyncAlert(failed, 5, error);
    expect(Buffer.byteLength(alert.description)).toBeLessThanOrEqual(MAX_ALERT_TEXT_BYTES);
    const props: any = fillNotificationProps(
      channel,
      entity,
      [status(`_j:${JSON.stringify(alert)}`)],
      "https://example.test"
    );
    // Unchanged by the alert's own bound: the stream list and the original truncation count survive.
    expect(props.description).toBe(alert.description);
    expect(props.description).toContain("Failed streams: ");
    expect(props.description).toContain("and 280 more");
    expect(props.description).toContain(boundText(error)!.split(" … ")[1]);
    expect(props.description).not.toContain(MARKER);
  });

  it("keeps the latest error in a warehouse batch alert with many failed tables", () => {
    const tables = Array.from({ length: 500 }, (_, i) => `${"t".repeat(100)}_${i}`);
    const details = batchIncidentDetails("500 of 510 tables failed", tables, "invalid credentials");
    expect(details).toContain("Latest error:\ninvalid credentials");
    expect(details).toContain("and 480 more");
    const props: any = fillNotificationProps(
      channel,
      entity,
      [status(`_j:${JSON.stringify({ incidentDetails: details })}`)],
      "https://example.test"
    );
    expect(props.incidentDetails).toBe(details);
    const worst = batchIncidentDetails("x", tables, huge());
    expect(Buffer.byteLength(worst)).toBeLessThanOrEqual(MAX_ALERT_TEXT_BYTES);
    expect(worst).not.toContain(MARKER);
  });
});
