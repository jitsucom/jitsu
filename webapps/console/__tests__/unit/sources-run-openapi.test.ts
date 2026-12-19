import { describe, expect, it } from "vitest";
import { OpenAPIRegistry, OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import "../../lib/openapi/setup";
import { route } from "../../pages/api/[workspaceId]/sources/run";
import { buildOpenApiSpec } from "../../lib/openapi/buildSpec";

// The console generates the task id of a manual run and ignores one sent by the caller. The parameter is still accepted so a
// caller keeps working, but a client that sends its own id and then polls with it gets `Task not found`: the published
// spec has to say that the id is ignored and where the real one comes from (JITSU-287 review).

function runParameter(name: string) {
  const registry = new OpenAPIRegistry();
  const fragment = route.toOpenAPISpec({ basePath: "/api/{workspaceId}/sources/run" });
  fragment.routes.forEach(r => registry.registerPath(r));
  const doc = new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: "3.0.3",
    info: { title: "t", version: "1" },
  });
  const operation: any = Object.values(doc.paths["/api/{workspaceId}/sources/run"] ?? {})[0];
  return (operation.parameters as any[]).find(p => p.name === name);
}

describe("the taskId parameter of sources/run in the published spec", () => {
  it("is marked deprecated and says the id is ignored", () => {
    const taskId = runParameter("taskId");
    expect(taskId).toBeDefined();
    expect(taskId.deprecated).toBe(true);
    expect(taskId.description).toMatch(/ignored/i);
  });

  it("tells clients to use the id returned by the run endpoint", () => {
    expect(runParameter("taskId").description).toMatch(/returned/i);
  });

  // `source_task` is keyed by the task id, so an id of an earlier run of the same sync still finds that run: a client that
  // polls with a reused id would read the old run's result as the result of the new one.
  it("says that an id sent by the caller cannot identify the new run, and may find an earlier one", () => {
    const description: string = runParameter("taskId").description;
    expect(description).toMatch(/cannot identify the (new|launched) run/i);
    expect(description).toMatch(/earlier run/i);
    expect(description).not.toMatch(/finds no task/i);
  });

  it("leaves the other parameters alone", () => {
    expect(runParameter("syncId").deprecated).toBeUndefined();
    expect(runParameter("syncId").required).toBe(true);
  });

  it("is the same in the document the console publishes at /api/spec", () => {
    const operation: any = Object.values(buildOpenApiSpec().paths["/api/{workspaceId}/sources/run"] ?? {})[0];
    const taskId = (operation.parameters as any[]).find(p => p.name === "taskId");
    expect(taskId?.deprecated).toBe(true);
    expect(taskId?.description).toMatch(/ignored/i);
  });
});
