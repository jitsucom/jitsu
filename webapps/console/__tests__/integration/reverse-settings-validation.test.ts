import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deps, seedWorkspace } from "./support/harness";
import { createReverseSync } from "../../lib/server/reverse-syncs";

// JITSU-321: `streamOptions` is a free-form record until the destination's provider checks it. A field the provider
// rejects is the caller's mistake: it answers 400 and names the field. In production an unexpected 500 is generic, so
// leaving it as the provider's raw ZodError would drop the field names the caller needs.
async function setup() {
  const { workspace } = await seedWorkspace();
  const { prisma } = deps();
  await prisma.workspace.update({ where: { id: workspace.id }, data: { featuresEnabled: ["reverse-etl"] } });
  const warehouse = await prisma.configurationObject.create({
    data: {
      workspaceId: workspace.id,
      type: "destination",
      config: { destinationType: "postgres", host: "never-contact.test" },
    },
  });
  const model = await prisma.configurationObject.create({
    data: {
      workspaceId: workspace.id,
      type: "model",
      config: {
        name: "Conversions",
        warehouseId: warehouse.id,
        query: "select gclid from unavailable_table",
        primaryKey: ["gclid"],
      },
    },
  });
  const destination = await prisma.configurationObject.create({
    data: { workspaceId: workspace.id, type: "destination", config: { name: "Google", destinationType: "google-ads" } },
  });
  const save = (streamOptions: Record<string, unknown>) =>
    createReverseSync(prisma, workspace.id, randomUUID(), {
      fromId: model.id,
      toId: destination.id,
      data: {
        version: 2,
        name: "Test",
        stream: "click-conversions",
        mode: "upsert",
        mapping: { gclid: "click", conversionTimestamp: "time" },
        streamOptions,
        schedule: "",
        timezone: "Etc/UTC",
        disabled: true,
      },
    });
  return { save };
}

describe("a provider rejecting the stream settings", () => {
  it("answers 400 and names the missing field", async () => {
    const { save } = await setup();
    await expect(save({})).rejects.toMatchObject({
      status: 400,
      message: "Invalid stream settings: conversionActionId: is required",
    });
  });

  it("names the field and the rule but not the rejected value", async () => {
    const { save } = await setup();
    const error: any = await save({ conversionActionId: "SUBMITTED-VALUE-abc" }).catch(e => e);
    expect(error.status).toBe(400);
    expect(error.message).toContain("conversionActionId");
    expect(JSON.stringify({ message: error.message, responseObject: error.responseObject })).not.toContain(
      "SUBMITTED-VALUE-abc"
    );
    expect(error.responseObject.issues[0]).toMatchObject({ path: ["conversionActionId"] });
  });

  it("names a field the provider does not know", async () => {
    const { save } = await setup();
    await expect(save({ conversionActionId: "123", surprise: true })).rejects.toMatchObject({
      status: 400,
      message: "Invalid stream settings: unknown field(s) surprise",
    });
  });

  it("still saves valid settings", async () => {
    const { save } = await setup();
    await expect(save({ conversionActionId: "123" })).resolves.toMatchObject({ id: expect.any(String) });
  });
});
