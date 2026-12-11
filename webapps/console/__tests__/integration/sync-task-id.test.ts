import { describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "./support/msw";
import { deps, seedWorkspace } from "./support/harness";
import { SyncService } from "../../lib/server/sync-service";

// `source_task.task_id` is the primary key and the row's only link to a workspace is its `sync_id`. A manual run used to take
// an optional `taskId` from the caller: a run started with the task id of another workspace's sync upserted that row (the
// other workspace lost the task from its history), and two concurrent runs with one id both started, with one row between
// them (JITSU-287 review). The console now ignores a task id from the caller and generates its own.

const sync = () => new SyncService({ prisma: deps().prisma, pgPool: deps().pgPool, clickhouse: deps().clickhouse });
const REQ = { headers: {} } as any;

async function seedSync(workspaceId: string) {
  const prisma = deps().prisma;
  const service = await prisma.configurationObject.create({
    data: {
      workspaceId,
      type: "service",
      config: { name: "github", package: "airbyte/source-github", version: "1.0.0", credentials: { token: "secret" } },
    },
  });
  const destination = await prisma.configurationObject.create({
    data: { workspaceId, type: "destination", config: { name: "wh", destinationType: "webhook" } },
  });
  return prisma.configurationObjectLink.create({
    data: { workspaceId, fromId: service.id, toId: destination.id, type: "sync", data: {} },
  });
}

/** answers the sync controller and records each run it is asked to start */
function fakeSyncctl() {
  const reads: string[] = [];
  server.use(
    http.post("http://syncctl.test.local/read", ({ request }) => {
      reads.push(new URL(request.url).searchParams.get("taskId") ?? "");
      return HttpResponse.json({ ok: true });
    })
  );
  return reads;
}

async function seedTask(syncId: string, taskId: string) {
  await deps().prisma.source_task.create({
    data: {
      task_id: taskId,
      sync_id: syncId,
      package: "airbyte/source-github",
      version: "1.0.0",
      status: "SUCCESS",
      description: "finished run of the owner",
    },
  });
}

const task = (taskId: string) => deps().prisma.source_task.findUniqueOrThrow({ where: { task_id: taskId } });

describe("a manual run started with a task id", () => {
  it("ignores the id: the controller gets a fresh one, and another sync's task is left alone", async () => {
    const reads = fakeSyncctl();
    const owner = await seedWorkspace({ role: "owner" });
    const ownerSync = await seedSync(owner.workspace.id);
    const taskId = `task-${ownerSync.id}`;
    await seedTask(ownerSync.id, taskId);
    const caller = await seedWorkspace({ role: "analyst" });
    const callerSync = await seedSync(caller.workspace.id);

    const res: any = await sync().runSync(
      caller.user,
      caller.workspace.id,
      { syncId: callerSync.id, taskId } as any,
      REQ
    );

    expect(res.ok).toBe(true);
    expect(res.taskId).not.toBe(taskId);
    expect(reads).toEqual([res.taskId]);
    expect(await task(taskId)).toMatchObject({
      sync_id: ownerSync.id,
      status: "SUCCESS",
      description: "finished run of the owner",
    });
    expect(await task(res.taskId)).toMatchObject({ sync_id: callerSync.id, status: "RUNNING" });
  });

  it("gives two concurrent runs with the same id one task each", async () => {
    const reads = fakeSyncctl();
    const a = await seedWorkspace({ role: "owner" });
    const b = await seedWorkspace({ role: "owner" });
    const syncA = await seedSync(a.workspace.id);
    const syncB = await seedSync(b.workspace.id);
    const taskId = `shared-${syncA.id}`;

    const [ra, rb]: any[] = await Promise.all([
      sync().runSync(a.user, a.workspace.id, { syncId: syncA.id, taskId } as any, REQ),
      sync().runSync(b.user, b.workspace.id, { syncId: syncB.id, taskId } as any, REQ),
    ]);

    expect([ra.ok, rb.ok]).toEqual([true, true]);
    expect(ra.taskId).not.toBe(rb.taskId);
    expect(new Set(reads)).toEqual(new Set([ra.taskId, rb.taskId]));
    expect(await task(ra.taskId)).toMatchObject({ sync_id: syncA.id });
    expect(await task(rb.taskId)).toMatchObject({ sync_id: syncB.id });
  });

  it("gets a fresh id of its own when none is given", async () => {
    const reads = fakeSyncctl();
    const caller = await seedWorkspace({ role: "editor" });
    const callerSync = await seedSync(caller.workspace.id);

    const res: any = await sync().runSync(caller.user, caller.workspace.id, { syncId: callerSync.id }, REQ);

    expect(res.ok).toBe(true);
    expect(reads).toEqual([res.taskId]);
    expect(await task(res.taskId)).toMatchObject({ sync_id: callerSync.id, status: "RUNNING" });
  });

  // syncctl (or the sidecar) can record the run before the console does: the console writes its row after the controller
  // accepted the run. A run that has already ended by then keeps its status.
  it.each(["FAILED", "SUCCESS", "CANCELLED", "PARTIAL", "TIME_EXCEEDED"])(
    "keeps the status %s that the controller recorded before the console wrote its row",
    async ended => {
      const owner = await seedWorkspace({ role: "owner" });
      const link = await seedSync(owner.workspace.id);
      server.use(
        http.post("http://syncctl.test.local/read", async ({ request }) => {
          const taskId = new URL(request.url).searchParams.get("taskId")!;
          await deps().prisma.source_task.create({
            data: {
              task_id: taskId,
              sync_id: link.id,
              package: "airbyte/source-github",
              version: "1.0.0",
              status: ended,
            },
          });
          return HttpResponse.json({ ok: true });
        })
      );

      const res: any = await sync().runSync(owner.user, owner.workspace.id, { syncId: link.id }, REQ);

      expect(res.ok).toBe(true);
      expect(await task(res.taskId)).toMatchObject({ sync_id: link.id, status: ended });
    }
  );

  it("still records the launch on a row that the controller inserted as RUNNING", async () => {
    const owner = await seedWorkspace({ role: "owner" });
    const link = await seedSync(owner.workspace.id);
    server.use(
      http.post("http://syncctl.test.local/read", async ({ request }) => {
        const taskId = new URL(request.url).searchParams.get("taskId")!;
        await deps().prisma.source_task.create({
          data: {
            task_id: taskId,
            sync_id: link.id,
            package: "airbyte/source-github",
            version: "1.0.0",
            status: "RUNNING",
          },
        });
        return HttpResponse.json({ ok: true });
      })
    );

    const res: any = await sync().runSync(owner.user, owner.workspace.id, { syncId: link.id }, REQ);

    expect(await task(res.taskId)).toMatchObject({ sync_id: link.id, status: "RUNNING", description: "Started" });
  });

  // The sidecar inserts the row of a run that ended first without an initiator, and the controller's later write skips a row that
  // is not RUNNING: the console is the only writer that knows who started a manual run.
  it("fills in who started the run on a row that ended first, and keeps its result", async () => {
    const owner = await seedWorkspace({ role: "owner" });
    const link = await seedSync(owner.workspace.id);
    server.use(
      http.post("http://syncctl.test.local/read", async ({ request }) => {
        const taskId = new URL(request.url).searchParams.get("taskId")!;
        await deps().prisma.source_task.create({
          data: {
            task_id: taskId,
            sync_id: link.id,
            package: "airbyte/source-github",
            version: "1.0.0",
            status: "FAILED",
            description: "stream issues failed",
          },
        });
        return HttpResponse.json({ ok: true });
      })
    );

    const res: any = await sync().runSync(owner.user, owner.workspace.id, { syncId: link.id }, REQ);

    const row = await task(res.taskId);
    expect(row).toMatchObject({ status: "FAILED", description: "stream issues failed" });
    expect(row.started_by).toMatchObject({ trigger: "manual" });
  });
});
