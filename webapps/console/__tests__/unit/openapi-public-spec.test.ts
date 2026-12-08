import { describe, expect, it } from "vitest";
import "../../lib/openapi/setup";
import { route as reverseSyncs } from "../../pages/api/[workspaceId]/reverse-etl/syncs";
import { getTagInfo, tagInfos } from "../../lib/openapi/tags";
import { ReverseSyncInput } from "../../lib/reverse-etl";
import { validateWebhookReverseSettings } from "@jitsu/destination-functions/src/functions/webhook/reverse-meta";

const SYNCS = "/api/{workspaceId}/reverse-etl/syncs";
const ops = reverseSyncs.toOpenAPISpec({ basePath: SYNCS }).routes;
const op = (method: string) => ops.find(r => r.method === method);

describe("OpenAPI: Reverse ETL syncs", () => {
  it("lists and creates syncs under the reverse-sync tag", () => {
    expect(op("get")?.summary).toBe("List Reverse ETL syncs");
    expect(op("get")?.tags).toEqual(["reverse-sync"]);
    expect(op("post")?.summary).toBe("Create a Reverse ETL sync");
    expect(op("post")?.tags).toEqual(["reverse-sync"]);
  });

  it("declares the 409 that create can return, and not on list", () => {
    const post: any = op("post")?.responses;
    expect(post["409"]?.description).toContain("Conflict");
    expect(post["409"]?.content?.["application/json"]?.schema?.shape?.message).toBeDefined();
    expect((op("get")?.responses as any)["409"]).toBeUndefined();
  });

  it("states the limits a caller can otherwise only discover by failing", () => {
    const description = op("post")?.description ?? "";
    expect(description).toContain("`method` must be `POST`");
    expect(description).toContain("only while the sync still exists with the same saved settings");
  });

  it("documents the create body with an example the route itself accepts", () => {
    const body: any = (op("post")?.request as any)?.body?.content?.["application/json"];
    const example = body?.example;
    expect(example?.requestId).toBeTruthy();
    // Customers copy this example, so it must pass the schema the handler enforces.
    expect(() => ReverseSyncInput.parse(example.sync)).not.toThrow();
    expect(example.sync.data.mode).toBe("upsert");
    expect(Object.keys(example.sync.data.mapping).length).toBeGreaterThan(0);
  });

  it("documents a webhook example that passes the webhook validation run on create", () => {
    const body: any = (op("post")?.request as any)?.body?.content?.["application/json"];
    const { data } = body.example.sync;
    // Same call the save path makes (references() in lib/server/reverse-syncs.ts): the model's primary key is `id`.
    expect(() =>
      validateWebhookReverseSettings(data, { primaryKey: ["id"] }, { url: "https://your-endpoint.example.com/hook" })
    ).not.toThrow();
  });
});

describe("OpenAPI: tag descriptions", () => {
  it.each(["model", "reverse-sync"])("tag %s has a name and a description", slug => {
    const info = getTagInfo(slug);
    expect(info?.name).toBeTruthy();
    expect(info?.description.length).toBeGreaterThan(40);
  });

  it("the model tag says a cursor must advance when a row changes", () => {
    const description = getTagInfo("model")?.description ?? "";
    expect(description).toContain("advances whenever a row changes");
    expect(description).toContain("updated_at");
    // A timestamp cursor can re-read a window, so repeats are possible and must be ignored by the receiver.
    expect(description).toContain("lookbackSeconds");
    expect(description).toContain("idempotencyKey");
  });

  it("tag slugs and display names are unique", () => {
    expect(new Set(tagInfos.map(t => t.slug)).size).toBe(tagInfos.length);
    expect(new Set(tagInfos.map(t => t.name)).size).toBe(tagInfos.length);
  });
});
