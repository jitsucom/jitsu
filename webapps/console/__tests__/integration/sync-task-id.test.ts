import { describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "./support/msw";
import { deps, seedWorkspace } from "./support/harness";
import { SyncService } from "../../lib/server/sync-service";

// A manual run takes an optional `taskId` from the caller. `source_task.task_id` is the primary key and the row's only link
// to a workspace is its `sync_id`, so a run started with the task id of another workspace's sync used to upsert that row:
// the other workspace lost the task from its history and the row was tied to the caller's sync (JITSU-287 review).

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

describe("a run started with a task id", () => {
  it("is refused when the task belongs to another sync, and that task is left alone", async () => {
    const reads = fakeSyncctl();
    const owner = await seedWorkspace({ role: "owner" });
    const ownerSync = await seedSync(owner.workspace.id);
    const taskId = `task-${ownerSync.id}`;
    await seedTask(ownerSync.id, taskId);
    const caller = await seedWorkspace({ role: "analyst" });
    const callerSync = await seedSync(caller.workspace.id);

    const res: any = await sync().runSync(caller.user, caller.workspace.id, { syncId: callerSync.id, taskId }, REQ);

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/task id/i);
    expect(reads).toEqual([]);
    expect(await task(taskId)).toMatchObject({
      sync_id: ownerSync.id,
      status: "SUCCESS",
      description: "finished run of the owner",
    });
  });

  it("starts with an id that no task uses yet, and records it for the caller's sync", async () => {
    const reads = fakeSyncctl();
    const caller = await seedWorkspace({ role: "analyst" });
    const callerSync = await seedSync(caller.workspace.id);
    const taskId = `fresh-${callerSync.id}`;

    const res: any = await sync().runSync(caller.user, caller.workspace.id, { syncId: callerSync.id, taskId }, REQ);

    expect(res.ok).toBe(true);
    expect(reads).toEqual([taskId]);
    expect(await task(taskId)).toMatchObject({ sync_id: callerSync.id, status: "RUNNING" });
  });

  it("may reuse the id of a task of its own sync", async () => {
    const reads = fakeSyncctl();
    const caller = await seedWorkspace({ role: "editor" });
    const callerSync = await seedSync(caller.workspace.id);
    const taskId = `own-${callerSync.id}`;
    await seedTask(callerSync.id, taskId);

    const res: any = await sync().runSync(caller.user, caller.workspace.id, { syncId: callerSync.id, taskId }, REQ);

    expect(res.ok).toBe(true);
    expect(reads).toEqual([taskId]);
    expect(await task(taskId)).toMatchObject({ sync_id: callerSync.id, status: "RUNNING" });
  });

  it("gets a fresh id of its own when none is given", async () => {
    const reads = fakeSyncctl();
    const caller = await seedWorkspace({ role: "editor" });
    const callerSync = await seedSync(caller.workspace.id);

    const res: any = await sync().runSync(caller.user, caller.workspace.id, { syncId: callerSync.id }, REQ);

    expect(res.ok).toBe(true);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toBe(res.taskId);
  });
});
