import { describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "./support/msw";
import { deps, seedWorkspace } from "./support/harness";
import { SyncService } from "../../lib/server/sync-service";
import { MASKED_SECRET } from "../../lib/schema/destinations";

// Happy paths against real Postgres (source_task join, source_state, task_log
// fallback), real ClickHouse (task_log), and MSW-faked syncctl.

const svc = () => new SyncService({ prisma: deps().prisma, pgPool: deps().pgPool, clickhouse: deps().clickhouse });

const PKG = { package: "airbyte/source-github", version: "1.0.0" };

async function seedSync(workspaceId: string) {
  const prisma = deps().prisma;
  const service = await prisma.configurationObject.create({
    data: { workspaceId, type: "service", config: { name: "github source", ...PKG, credentials: { token: "secret" } } },
  });
  const destination = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "wh", destinationType: "webhook" } },
  });
  return prisma.configurationObjectLink.create({
    data: { workspaceId, fromId: service.id, toId: destination.id, type: "sync", data: {} },
  });
}

const mkTask = (syncId: string, taskId: string, status: string, startedAt: string) => ({
  sync_id: syncId,
  task_id: taskId,
  ...PKG,
  status,
  started_at: new Date(startedAt),
});

/**
 * ClickHouse DateTime64(3) literal for `minutesAgo` minutes before now.
 *
 * Rows written to ClickHouse must be stamped relative to now, not with a fixed
 * date: task_log carries `TTL toDateTime(timestamp) + INTERVAL 3 MONTH DELETE`
 * (clickhouse-init.ts), so a fixed date eventually falls outside that window and
 * ClickHouse drops the row at insert. The test then reads back nothing and fails
 * on every branch from that day on, whatever the change under test.
 */
const chTs = (minutesAgo: number) =>
  new Date(Date.now() - minutesAgo * 60_000).toISOString().replace("T", " ").replace("Z", "");

const mkLog = (taskId: string, syncId: string, timestamp: string | Date, message: string) => ({
  task_id: taskId,
  sync_id: syncId,
  timestamp,
  level: "INFO",
  logger: "sync",
  message,
});

describe("SyncService", () => {
  it.each(["sync", "reverse-sync"])("dispatches cancellation with the correct kind for %s", async type => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    await deps().prisma.configurationObjectLink.update({ where: { id: sync.id }, data: { type } });
    let query: URLSearchParams | undefined;
    server.use(
      http.get("http://syncctl.test.local/cancel", ({ request }) => {
        query = new URL(request.url).searchParams;
        return HttpResponse.json({ ok: true });
      })
    );
    expect((await svc().cancelSync(user, workspace.id, { syncId: sync.id, taskId: "waiting-task" })).ok).toBe(true);
    expect(query?.get("kind")).toBe(type === "reverse-sync" ? "reverse" : null);
    expect(query?.get("workspaceId")).toBe(workspace.id);
    expect(query?.get("taskId")).toBe("waiting-task");
  });
  it("runSync posts to syncctl and records a RUNNING source_task through the prisma singleton", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);

    let syncctlQuery: URLSearchParams | undefined;
    server.use(
      http.post("http://syncctl.test.local/read", ({ request }) => {
        syncctlQuery = new URL(request.url).searchParams;
        return HttpResponse.json({ ok: true });
      })
    );

    const req = { headers: { host: "console.test.local" } } as any;
    const res = await svc().runSync(user, workspace.id, { syncId: sync.id }, req);
    expect(res.ok).toBe(true);
    expect(res.taskId).toBeTruthy();
    expect(syncctlQuery?.get("syncId")).toBe(sync.id);
    expect(syncctlQuery?.get("fullSync")).toBe("false");

    // scheduleSync wrote the task via the db.prisma() singleton — same database
    const task = await deps().prisma.source_task.findUniqueOrThrow({ where: { task_id: res.taskId! } });
    expect(task).toMatchObject({ sync_id: sync.id, status: "RUNNING", package: "airbyte/source-github" });

    // a second manual run is rejected while the task row is RUNNING
    const again = await svc().runSync(user, workspace.id, { syncId: sync.id }, req);
    expect(again.ok).toBe(false);
    expect(again.error).toMatch(/already running/);
  });

  it("listSyncTasks joins source_task to the workspace's syncs only", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const { workspace: foreign } = await seedWorkspace();
    const foreignSync = await seedSync(foreign.id);

    await deps().prisma.source_task.createMany({
      data: [
        mkTask(sync.id, "task-ok", "SUCCESS", "2026-07-01T10:00:00Z"),
        mkTask(sync.id, "task-running", "RUNNING", "2026-07-01T11:00:00Z"),
        mkTask(foreignSync.id, "task-foreign", "SUCCESS", "2026-07-01T12:00:00Z"),
      ],
    });

    const all = await svc().listSyncTasks(user, workspace.id, {});
    expect(all.ok).toBe(true);
    expect(all.tasks.map((t: any) => t.task_id).sort()).toEqual(["task-ok", "task-running"]);

    const filtered = await svc().listSyncTasks(user, workspace.id, { status: "RUNNING" });
    expect(filtered.tasks.map((t: any) => t.task_id)).toEqual(["task-running"]);

    const byId = await svc().listSyncTasks(user, workspace.id, { taskId: "task-ok" });
    expect(byId.ok).toBe(true);
    expect(byId.task.task_id).toBe("task-ok");

    // a foreign task id doesn't resolve through this workspace's join
    const foreignById = await svc().listSyncTasks(user, workspace.id, { taskId: "task-foreign" });
    expect(foreignById.ok).toBe(false);
  });

  it("latestSyncTasks returns the newest non-skipped task per sync, workspace-scoped", async () => {
    const { user, workspace } = await seedWorkspace();
    const syncA = await seedSync(workspace.id);
    const syncB = await seedSync(workspace.id);
    const { workspace: foreign } = await seedWorkspace();
    const foreignSync = await seedSync(foreign.id);

    await deps().prisma.source_task.createMany({
      data: [
        mkTask(syncA.id, "a-old", "SUCCESS", "2026-07-01T10:00:00Z"),
        mkTask(syncA.id, "a-new", "FAILED", "2026-07-02T10:00:00Z"),
        mkTask(syncA.id, "a-skipped", "SKIPPED", "2026-07-03T10:00:00Z"), // newest but skipped
        mkTask(syncB.id, "b-1", "SUCCESS", "2026-07-01T10:00:00Z"),
        mkTask(foreignSync.id, "f-1", "SUCCESS", "2026-07-01T10:00:00Z"),
      ],
    });

    // the foreign sync id is silently dropped by the workspace scoping
    const res = await svc().latestSyncTasks(user, workspace.id, [syncA.id, syncB.id, foreignSync.id]);
    expect(res.ok).toBe(true);
    expect(Object.keys(res.tasks).sort()).toEqual([syncA.id, syncB.id].sort());
    expect(res.tasks[syncA.id].task_id).toBe("a-new");
    expect(res.tasks[syncB.id].task_id).toBe("b-1");
  });

  it("keeps a released spec retryable when an older inline response arrives late", async () => {
    const { user, workspace } = await seedWorkspace();
    const service = svc();
    const pkg = { ...PKG, version: "1.2.3" };
    let calls = 0;
    let ownership: string | null = null;
    server.use(
      http.get("http://syncctl.test.local/spec", async ({ request }) => {
        calls++;
        if (calls === 1) {
          // The managed pod failed and released its marker before the
          // slower, already-finished inline attempt returned to Console.
          await deps().pgPool.query(
            "insert into newjitsu.source_spec (package, version, timestamp, error) values ($1, $2, now(), 'retry:syncctl')",
            [pkg.package, pkg.version]
          );
          return HttpResponse.json({ ok: true });
        }
        ownership = new URL(request.url).searchParams.get("replaceManaged");
        const pendingMarker = `pending:syncctl:pod-${calls}`;
        await deps().pgPool.query("update newjitsu.source_spec set error = $3 where package = $1 and version = $2", [
          pkg.package,
          pkg.version,
          pendingMarker,
        ]);
        return HttpResponse.json({ ok: true, pendingMarker });
      })
    );
    for (let i = 0; i < 3; i++) {
      expect((await service.getConnectorSpec(user, workspace.id, pkg)).pending).toBe(true);
    }
    expect(calls).toBe(2);
    expect(ownership).toBe("true");
    await deps().pgPool.query(
      "update newjitsu.source_spec set timestamp = now() - interval '2 hours' where package = $1 and version = $2",
      [pkg.package, pkg.version]
    );
    expect((await service.getConnectorSpec(user, workspace.id, pkg)).pending).toBe(true);
    expect(calls).toBe(2);
    await deps().pgPool.query(
      "update newjitsu.source_spec set error = 'pending', timestamp = now() where package = $1 and version = $2",
      [pkg.package, pkg.version]
    );
    expect((await service.getConnectorSpec(user, workspace.id, pkg)).pending).toBe(true);
    expect(calls).toBe(2);
  });

  it("asks inline syncctl to take ownership when forcing a managed spec refresh", async () => {
    const { user, workspace } = await seedWorkspace();
    const pkg = { ...PKG, version: "1.2.7" };
    await deps().pgPool.query(
      "insert into newjitsu.source_spec (package, version, timestamp, error) values ($1, $2, now(), 'pending:syncctl:old')",
      [pkg.package, pkg.version]
    );
    let replacement: string | null = null;
    server.use(
      http.get("http://syncctl.test.local/spec", ({ request }) => {
        replacement = new URL(request.url).searchParams.get("replaceManaged");
        return HttpResponse.json({ ok: true, pendingMarker: "pending:syncctl:replacement" });
      })
    );
    expect((await svc().getConnectorSpec(user, workspace.id, { ...pkg, force: true })).pending).toBe(true);
    expect(replacement).toBe("true");
  });

  it("keeps a controller-owned spec marker when an inline response arrives late", async () => {
    const { user, workspace } = await seedWorkspace();
    const pkg = { ...PKG, version: "1.2.4" };
    const args = [pkg.package, pkg.version];
    server.use(
      http.get("http://syncctl.test.local/spec", async () => {
        await deps().pgPool.query(
          "insert into newjitsu.source_spec (package, version, timestamp, error) values ($1, $2, now(), 'pending:syncctl:new')",
          args
        );
        return HttpResponse.json({ ok: true });
      })
    );
    expect((await svc().getConnectorSpec(user, workspace.id, pkg)).pending).toBe(true);
    const result = await deps().pgPool.query(
      "select error from newjitsu.source_spec where package = $1 and version = $2",
      args
    );
    expect(result.rows[0].error).toBe("pending:syncctl:new");
  });

  it.each([false, true])("preserves a spec completed before a late inline response (force=%s)", async force => {
    const { user, workspace } = await seedWorkspace();
    const pkg = { ...PKG, version: force ? "1.2.5" : "1.2.6" };
    const args = [pkg.package, pkg.version];
    const writeSpec = (name: string) =>
      deps().pgPool.query(
        `insert into newjitsu.source_spec (package, version, timestamp, specs) values ($1, $2, now(), $3)
         on conflict (package,version) do update set specs = excluded.specs`,
        [...args, JSON.stringify({ name })]
      );
    if (force) await writeSpec("previous");
    let receivedForce: string | null = null;
    server.use(
      http.get("http://syncctl.test.local/spec", async ({ request }) => {
        receivedForce = new URL(request.url).searchParams.get("force");
        await writeSpec("completed");
        return HttpResponse.json({ ok: true });
      })
    );
    const service = svc();
    expect((await service.getConnectorSpec(user, workspace.id, { ...pkg, force })).pending).toBe(true);
    expect(receivedForce).toBe(String(force));
    expect((await service.getConnectorSpec(user, workspace.id, pkg)).specs).toEqual({ name: "completed" });
  });

  it("dispatches preflight with the authorized workspace ID even for slug routes and conflicting config", async () => {
    const { user, workspace } = await seedWorkspace();
    const { workspace: other } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const calls: string[][] = [];
    const capture = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      calls.push([url.pathname, ...url.searchParams.getAll("workspaceId")]);
      return HttpResponse.json({ ok: true });
    };
    server.use(
      http.post("http://syncctl.test.local/check", capture),
      http.post("http://syncctl.test.local/discover", capture),
      http.get("http://syncctl.test.local/spec", capture)
    );
    const service = svc();
    const slug = workspace.slug!;
    const saved = await service.triggerSourceCheck(user, slug, { serviceId: sync.fromId });
    expect(saved.pending).toBe(true);
    expect((await service.getSourceCheckResult(user, slug, saved.storageKey)).pending).toBe(true);
    const inline = await service.triggerSourceCheck(user, workspace.id, {
      config: { ...PKG, workspaceId: other.id, credentials: {} },
      storageKey: `${workspace.id}_inline_test`,
    });
    expect(inline.pending).toBe(true);
    expect((await service.discoverStreams(user, slug, { serviceId: sync.fromId, force: true })).pending).toBe(true);
    expect((await service.getConnectorSpec(user, slug, { ...PKG, force: true })).pending).toBe(true);
    await expect(service.getConnectorSpec(user, other.id, { ...PKG, force: true })).rejects.toMatchObject({
      status: 403,
    });
    expect(calls).toEqual([
      ["/check", workspace.id],
      ["/check", workspace.id],
      ["/discover", workspace.id],
      ["/spec", workspace.id],
    ]);
  });

  it.each(["cuid", "legacy"])("prefers an exact %s workspace ID over a colliding slug", async kind => {
    const { user, workspace } = await seedWorkspace();
    const other = await seedWorkspace();
    const prisma = deps().prisma;
    const id = kind === "cuid" ? workspace.id : `legacy-${workspace.id}`;
    if (kind === "legacy") {
      await prisma.workspace.create({
        data: { id, name: "Legacy workspace", workspaceAccess: { create: { userId: user.internalId! } } },
      });
    }
    await prisma.workspace.update({ where: { id: other.workspace.id }, data: { slug: id } });
    const dispatched: (string | null)[] = [];
    server.use(
      http.get("http://syncctl.test.local/spec", ({ request }) => {
        dispatched.push(new URL(request.url).searchParams.get("workspaceId"));
        return HttpResponse.json({ ok: true });
      })
    );
    const service = svc();
    expect((await service.getConnectorSpec(user, id, { ...PKG, force: true })).pending).toBe(true);
    await expect(service.getConnectorSpec(other.user, id, { ...PKG, force: true })).rejects.toMatchObject({
      status: 403,
    });
    expect(dispatched).toEqual([id]);

    // Only active IDs take precedence. Check membership again against the slug owner.
    await prisma.workspace.update({ where: { id }, data: { deleted: true } });
    await expect(service.getConnectorSpec(user, id, { ...PKG, force: true })).rejects.toMatchObject({
      status: 403,
    });
    expect((await service.getConnectorSpec(other.user, id, { ...PKG, force: true })).pending).toBe(true);
    expect(dispatched).toEqual([id, other.workspace.id]);

    await prisma.workspace.update({ where: { id: other.workspace.id }, data: { deleted: true } });
    await expect(service.getConnectorSpec(other.user, id, { ...PKG, force: true })).rejects.toMatchObject({
      status: 403,
    });
    expect(dispatched).toHaveLength(2);
  });

  it("resolves a CUID-shaped slug before an admin requests a spec", async () => {
    const { user, workspace } = await seedWorkspace({ admin: true, member: false });
    const slug = `c${workspace.id.slice(1, 24)}-`;
    await deps().prisma.workspace.update({ where: { id: workspace.id }, data: { slug } });
    let dispatched: string | null = null;
    server.use(
      http.get("http://syncctl.test.local/spec", ({ request }) => {
        dispatched = new URL(request.url).searchParams.get("workspaceId");
        return HttpResponse.json({ ok: true });
      })
    );
    expect((await svc().getConnectorSpec(user, slug, { ...PKG, force: true })).pending).toBe(true);
    expect(dispatched).toBe(workspace.id);
  });

  it("scopes check results to the permanent workspace ID when a slug is reassigned", async () => {
    const { user, workspace } = await seedWorkspace();
    const next = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const slug = workspace.slug!;
    const editorKey = `${slug}_service_hash`;
    const key = `${workspace.id}_service_hash`;
    let dispatched: string | null = null;
    server.use(
      http.post("http://syncctl.test.local/check", ({ request }) => {
        dispatched = new URL(request.url).searchParams.get("storageKey");
        return HttpResponse.json({ ok: true });
      })
    );
    const service = svc();
    const result = await service.triggerSourceCheck(user, slug, {
      config: { ...PKG, id: sync.fromId, credentials: { token: MASKED_SECRET } },
      storageKey: editorKey,
    });
    expect(result).toMatchObject({ pending: true, storageKey: key });
    expect(dispatched).toBe(key);
    const prisma = deps().prisma;
    await prisma.source_check.createMany({
      data: [
        { ...PKG, key, status: "FAILED", description: "private error" },
        { ...PKG, key: editorKey, status: "FAILED", description: "old slug error" },
      ],
    });
    expect((await service.getSourceCheckResult(user, slug, editorKey)).error).toBe("private error");
    await prisma.workspace.update({ where: { id: workspace.id }, data: { slug: null } });
    await prisma.workspace.update({ where: { id: next.workspace.id }, data: { slug } });
    expect((await service.getSourceCheckResult(next.user, slug, editorKey)).pending).toBe(true);
    expect((await service.getSourceCheckResult(next.user, slug, key)).error).toMatch(/doesn't belong/);
  });

  it("triggerSourceCheck with a caller config unmasks secrets from the stored object", async () => {
    const { user, workspace } = await seedWorkspace();
    const stored = await deps().prisma.configurationObject.create({
      data: { workspaceId: workspace.id, type: "service", config: { ...PKG, credentials: { token: "real-secret" } } },
    });

    let posted: any;
    server.use(
      http.post("http://syncctl.test.local/check", async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json({ ok: true });
      })
    );

    // the UI generates its own storage key (with a per-query suffix) and sends
    // the possibly-unsaved editor config with masked secrets
    const storageKey = `${workspace.id}_${stored.id}_somehash_query1`;
    const res = await svc().triggerSourceCheck(user, workspace.id, {
      config: { id: stored.id, ...PKG, credentials: { token: MASKED_SECRET } },
      storageKey,
    });
    expect(res).toMatchObject({ ok: false, pending: true, storageKey });
    expect(posted.source.credentials.token).toBe("real-secret");
  });

  it("source check storage keys of a prefix-colliding workspace are rejected", async () => {
    const { user, workspace } = await seedWorkspace();
    // workspace "ws1" must not accept keys of "ws10" — an exact `${workspaceId}_` segment is required
    const foreignKey = `${workspace.id}0_service_hash`;
    const config = { ...PKG, credentials: {} };

    const check = await svc().triggerSourceCheck(user, workspace.id, { config, storageKey: foreignKey });
    expect(check).toMatchObject({ ok: false, error: expect.stringMatching(/doesn't belong/) });

    const poll = await svc().getSourceCheckResult(user, workspace.id, foreignKey);
    expect(poll).toMatchObject({ ok: false, error: expect.stringMatching(/doesn't belong/) });
  });

  it("setSyncState upserts a stream cursor and refuses while the sync runs", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const prisma = deps().prisma;
    await prisma.source_state.create({ data: { sync_id: sync.id, stream: "issues", state: { cursor: "old" } } });

    const set = (stream: string, cursor: string) =>
      svc().setSyncState(user, workspace.id, { syncId: sync.id, stream, state: { cursor } });

    const updated = await set("issues", "new");
    expect(updated.ok).toBe(true);
    expect(JSON.parse(updated.state.issues)).toEqual({ cursor: "new" });

    const inserted = await set("pulls", "p1");
    expect(Object.keys(inserted.state).sort()).toEqual(["issues", "pulls"]);

    await prisma.source_task.create({
      data: mkTask(sync.id, "task-running-state-edit", "RUNNING", "2026-07-01T10:00:00Z"),
    });
    const blocked = await set("issues", "nope");
    expect(blocked).toMatchObject({ ok: false, error: expect.stringMatching(/running/i) });
  });

  it("getSyncState reads and resetSyncState deletes source_state rows", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);
    const prisma = deps().prisma;
    await prisma.source_state.createMany({
      data: [
        { sync_id: sync.id, stream: "issues", state: { cursor: "2026-07-01" } },
        { sync_id: sync.id, stream: "pulls", state: { cursor: "2026-06-15" } },
      ],
    });

    const state = await svc().getSyncState(user, workspace.id, sync.id);
    expect(state.ok).toBe(true);
    expect(Object.keys(state.state).sort()).toEqual(["issues", "pulls"]);
    expect(JSON.parse(state.state.issues)).toEqual({ cursor: "2026-07-01" });

    // reset one stream
    const afterStream = await svc().resetSyncState(user, workspace.id, { syncId: sync.id, stream: "issues" });
    expect(afterStream.ok).toBe(true);
    expect(Object.keys(afterStream.state)).toEqual(["pulls"]);

    // reset the rest
    const afterAll = await svc().resetSyncState(user, workspace.id, { syncId: sync.id });
    expect(afterAll.state).toEqual({});
    expect(await prisma.source_state.count({ where: { sync_id: sync.id } })).toBe(0);
  });

  it("getSyncLogs reads ClickHouse task_log and falls back to the Postgres copy", async () => {
    const { user, workspace } = await seedWorkspace();
    const sync = await seedSync(workspace.id);

    // ClickHouse path
    await deps().clickhouse.insert({
      table: "task_log",
      format: "JSONEachRow",
      clickhouse_settings: { wait_end_of_query: 1 },
      values: [mkLog("task-ch", sync.id, chTs(61), "started"), mkLog("task-ch", sync.id, chTs(60), "finished")],
    });
    const chLogs = await svc().getSyncLogs(user, workspace.id, { syncId: sync.id, taskId: "task-ch" });
    expect(chLogs.ok).toBe(true);
    expect(chLogs.logs.map((l: any) => l.message)).toEqual(["finished", "started"]); // newest first

    // Postgres fallback: nothing in ClickHouse for this task
    await deps().prisma.task_log.create({
      data: mkLog("task-pg", sync.id, new Date("2026-07-01T10:00:00Z"), "from postgres"),
    });
    const pgLogs = await svc().getSyncLogs(user, workspace.id, { syncId: sync.id, taskId: "task-pg" });
    expect(pgLogs.ok).toBe(true);
    expect(pgLogs.logs.map((l: any) => l.message)).toEqual(["from postgres"]);
  });
});
