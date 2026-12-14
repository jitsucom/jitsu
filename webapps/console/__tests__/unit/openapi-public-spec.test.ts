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

  it("scopes the 409 to the checks that return it and says other settings errors may be a 500", () => {
    const conflict: string = (op("post")?.responses as any)["409"]?.description ?? "";
    // Provider-option schema errors are rethrown as ZodError and surface as 500 (lib/api.ts), so the 409 must not claim them.
    expect(conflict).not.toContain("the settings fail the destination's checks");
    expect(conflict).toContain("webhook checks");
    // streamRequirementErrors runs for every destination, so missing stream settings or mappings are a 409 too.
    expect(conflict).toContain("required settings or mappings");
    expect(conflict).toContain("may currently be returned as 500, not 409");
  });

  it.each(["get", "post"] as const)("tells %s callers to use the workspace id, not the slug", method => {
    const description = op(method)?.description ?? "";
    // verifyAccessWithRole resolves a slug only for the access check; the handlers use the value as sent.
    expect(description).toContain("workspace id");
    expect(description).toContain("not the slug");
    expect(description).toContain("GET /api/workspace/{workspaceIdOrSlug}");
  });

  it("states the limits a caller can otherwise only discover by failing", () => {
    const description = op("post")?.description ?? "";
    expect(description).toContain("`method` must be `POST`");
  });

  it("describes a replayed requestId against the sync's current saved settings", () => {
    const description = op("post")?.description ?? "";
    expect(description).toContain("checked against the sync's current saved settings");
    // Editing the sync to match the request makes a replay succeed, which a caller relying on 409 must know.
    expect(description).toContain("matches them");
  });

  it("warns that the save check is looser than the scheduler", () => {
    const description = op("post")?.description ?? "";
    expect(description).toContain("`H * * * *`");
    expect(description).toContain("not valid for the scheduler");
  });

  it("does not call an empty timezone invalid: the sync controller treats it as UTC", () => {
    const description = op("post")?.description ?? "";
    // bulker/sync-controller/repository.go replaces an empty timezone with Etc/UTC before the CronJob is built.
    expect(description).not.toContain("an empty timezone");
    expect(description).not.toContain("never send an empty string");
    expect(description).toContain("an empty string is also treated as UTC");
  });

  it("names the Kubernetes cron dialect, including the weekday numbering", () => {
    const description = op("post")?.description ?? "";
    // The save check accepts weekday 7 for Sunday; the Kubernetes CronJob accepts 0 to 6 only.
    expect(description).toContain("Kubernetes CronJob");
    expect(description).toContain("`0` is Sunday");
    expect(description).toContain("`0 0 * * 7`");
  });

  it("states that a webhook sync needs a nonzero storage duration even though create succeeds", () => {
    const description = op("post")?.description ?? "";
    // Create does no retention check; the export then drops the schedule and a manual run is refused with 409.
    expect(description).toContain("storage duration");
    expect(description).toContain("is not scheduled");
    expect(description).toContain("Only mapped columns are sent");
  });

  it("says a webhook sync cannot compose objects", () => {
    const description = op("post")?.description ?? "";
    // The schema exposes objectMappings for every provider, but the webhook stream refuses it with a 409.
    expect(description).toContain("`data.objectMappings`");
    expect(description).toContain("shape nested objects in the model SQL");
  });

  it("says a webhook endpoint must be public and nested JSON needs leaveAsIs", () => {
    const description = op("post")?.description ?? "";
    // Create checks only the URL's form; delivery refuses private addresses (blocked_address).
    expect(description).toContain("reachable on a public address");
    expect(description).toContain("`blocked_address`");
    // Flattening renames `details` to `details_status`, so an identity mapping of `details` sends no value.
    expect(description).toContain('`nestedObjects: "leaveAsIs"`');
    expect(description).toContain("`details_status`");
    // The webhook row type turns a missing field into null; empty objects and arrays are not expanded.
    expect(description).toContain("sends `null`");
    expect(description).toContain("empty objects and arrays are kept");
    // One blocked address blocks the whole hostname.
    expect(description).toContain("every address its hostname resolves to must be public");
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
    // A timestamp cursor can re-read a window, so repeats are possible.
    expect(description).toContain("lookbackSeconds");
    // The key identifies content, not an update: a state that returns to an earlier value reuses an old key.
    expect(description).toContain("idempotencyKey");
    expect(description).toContain("identifies its content");
    expect(description).toContain("version column");
    // Selecting the column in the model is not enough: only mapped columns are sent.
    expect(description).toContain("in the sync's `data.mapping`");
    // Without lookback, the saved position is the (cursor value, primary key) pair, so same-timestamp late rows can be missed.
    expect(description).toContain("same cursor value");
    expect(description).toContain("sorts after");
  });

  it("tag slugs and display names are unique", () => {
    expect(new Set(tagInfos.map(t => t.slug)).size).toBe(tagInfos.length);
    expect(new Set(tagInfos.map(t => t.name)).size).toBe(tagInfos.length);
  });
});
