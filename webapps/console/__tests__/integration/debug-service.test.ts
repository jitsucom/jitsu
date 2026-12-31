import { generateKeyPairSync } from "node:crypto";
import { verifyFunctionsRequest } from "juava/src/functions-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "./support/msw";
import { deps, seedWorkspace } from "./support/harness";
import { DebugService } from "../../lib/server/debug-service";

// Happy paths: the stored function's draft code is loaded from real Postgres
// and dispatched to the functions server (MSW at the baseline
// FUNCTIONS_SERVER_URL_TEMPLATE with ${workspaceId} → deploymentId).

const svc = () => new DebugService({ prisma: deps().prisma });

const requestKeys = generateKeyPairSync("ed25519");
const publicKey = requestKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

describe("DebugService", () => {
  beforeEach(() => {
    vi.stubEnv(
      "FUNCTIONS_SERVER_PRIVATE_KEY",
      requestKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    );
  });
  it("runFunction posts the stored draft to the workspace's functions server", async () => {
    const { user, workspace } = await seedWorkspace();
    const fn = await deps().prisma.configurationObject.create({
      data: {
        workspaceId: workspace.id,
        type: "function",
        config: {
          name: "enrich",
          code: "export default async () => 'deployed'",
          draft: "export default async () => 'draft'",
        },
      },
    });
    await deps().prisma.functionsServer.create({
      data: {
        workspaceId: workspace.id,
        class: "free",
        deploymentId: "dep1",
        connections: [],
        emptyConnections: [],
        profileBuilders: [],
      },
    });

    let posted: any;
    const runResult = { result: "ok", store: {}, logs: [{ level: "info", message: "ran" }] };
    server.use(
      http.post("http://fs-dep1.test.local/udfrun", async ({ request }) => {
        const bytes = new Uint8Array(await request.arrayBuffer());
        expect(verifyFunctionsRequest(publicKey, "dep1", request, bytes)).toBe(true);
        posted = JSON.parse(Buffer.from(bytes).toString());
        return HttpResponse.json(runResult);
      })
    );

    const res = await svc().runFunction(user, workspace.id, {
      functionId: fn.id,
      event: { type: "track", event: "signup" },
    });
    expect(res).toEqual(runResult); // handler response returned verbatim
    // the DRAFT was posted (falls back to code only when there is no draft)
    expect(posted.code).toBe("export default async () => 'draft'");
    expect(posted.functionId).toBe(fn.id);
    expect(posted.workspaceId).toBe(workspace.id);
    expect(posted.event).toEqual({ type: "track", event: "signup" });
  });

  it("runFunction answers a failed functions server call with a fixed 502, not its URL or answer", async () => {
    const { user, workspace } = await seedWorkspace();
    const fn = await deps().prisma.configurationObject.create({
      data: { workspaceId: workspace.id, type: "function", config: { name: "enrich", code: "export default 1" } },
    });
    await deps().prisma.functionsServer.create({
      data: {
        workspaceId: workspace.id,
        class: "free",
        deploymentId: "dep2",
        connections: [],
        emptyConnections: [],
        profileBuilders: [],
      },
    });
    for (const answer of [
      () => new HttpResponse("<html>HOST_MARKER_448 upstream fs-premium.internal:3401</html>", { status: 502 }),
      () => HttpResponse.error(),
    ]) {
      server.use(http.post("http://fs-dep2.test.local/udfrun", answer));
      const err: any = await svc()
        .runFunction(user, workspace.id, { functionId: fn.id, event: {} })
        .then(
          () => undefined,
          e => e
        );
      expect(err?.status).toBe(502);
      expect(err.message).toBe("Function run is unavailable right now. Try again in a minute.");
      expect(JSON.stringify({ message: err.message, ...err.responseObject })).not.toMatch(
        /HOST_MARKER|fs-dep2|internal/
      );
    }
  });

  it("runFunction reports FunctionRuntimeNotReady when the workspace has no functions server", async () => {
    const { user, workspace } = await seedWorkspace();
    const fn = await deps().prisma.configurationObject.create({
      data: {
        workspaceId: workspace.id,
        type: "function",
        config: { name: "enrich", code: "export default async () => 1" },
      },
    });
    const res = await svc().runFunction(user, workspace.id, { functionId: fn.id, event: {} });
    expect(res.error?.name).toBe("FunctionRuntimeNotReady");
  });
});
