import { describe, expect, it } from "vitest";
import { restorableCatalog, savedTableName, streamsFromSyncOptions } from "../../lib/shared/configured-streams";

// The sync editor draws one row per stream of the connector catalog. A viewer who cannot start the discover job gets no catalog
// on a cold cache, and the editor then lists the streams the sync is configured with, read-only.

describe("the streams of the sync editor without a catalog", () => {
  it("lists the enabled and the disabled streams by their key, in order", () => {
    const streams = streamsFromSyncOptions({
      streams: { "public.users": { sync_mode: "full_refresh" }, issues: { sync_mode: "full_refresh" } },
      disabledStreams: { "a.b": { sync_mode: "full_refresh" } },
    });
    expect(streams.map(s => s.name)).toEqual(["a.b", "issues", "public.users"]);
  });

  it("offers only the configured sync mode, so the row shows what is set", () => {
    const [stream] = streamsFromSyncOptions({
      streams: { issues: { sync_mode: "incremental", cursor_field: ["id"] } },
    });
    expect(stream?.supported_sync_modes).toEqual(["incremental"]);
  });

  // The editor reads `json_schema.properties` of an incremental stream to build the cursor options
  it("gives an incremental stream its saved cursor as the only option, so drawing it cannot throw", () => {
    const [stream] = streamsFromSyncOptions({
      streams: { issues: { sync_mode: "incremental", cursor_field: ["id"] } },
    });
    expect(Object.keys(stream?.json_schema.properties ?? { missing: 1 })).toEqual(["id"]);
    const [full] = streamsFromSyncOptions({ streams: { issues: { sync_mode: "full_refresh" } } });
    expect(full?.json_schema.properties).toEqual({});
  });

  it("lists nothing when no stream is configured", () => {
    expect(streamsFromSyncOptions({})).toEqual([]);
    expect(streamsFromSyncOptions({ streams: {} })).toEqual([]);
  });

  it("lists a stream once when it is in both maps", () => {
    const streams = streamsFromSyncOptions({
      streams: { issues: { sync_mode: "incremental", cursor_field: ["id"] } },
      disabledStreams: { issues: { sync_mode: "full_refresh" } },
    });
    expect(streams).toHaveLength(1);
    expect(streams[0]?.supported_sync_modes).toEqual(["incremental"]);
  });
});

// The default table of a stream depends on the catalog (its namespace and table name template), and the stream key saved with
// the sync is only `<namespace>.<name>`. Without the catalog the editor shows a saved name and nothing else.
describe("the table shown without a catalog", () => {
  it("is the name saved with the sync, enabled or disabled stream", () => {
    const options = {
      streams: { "public.users": { table_name: "people" } },
      disabledStreams: { issues: { table_name: "gh_issues" } },
    };
    expect(savedTableName(options, "public.users")).toBe("people");
    expect(savedTableName(options, "issues")).toBe("gh_issues");
  });

  it("is empty when no name is saved, never a name built from the key", () => {
    expect(savedTableName({ streams: { "public.users": {} } }, "public.users")).toBe("");
    expect(savedTableName({}, "public.users")).toBe("");
  });
});

// A refresh clears the catalog on screen and puts it back if the refresh fails. On Create Sync the source can change meanwhile.
describe("the catalog put back after a failed refresh", () => {
  const backup = { serviceId: "source-a", catalog: { streams: [{ name: "a" }] } };

  it("is the one that was on screen, for the same source", () => {
    expect(restorableCatalog(backup, "source-a")).toBe(backup.catalog);
  });

  it("is nothing when the source changed meanwhile", () => {
    expect(restorableCatalog(backup, "source-b")).toBeUndefined();
    expect(restorableCatalog(backup, undefined)).toBeUndefined();
  });

  it("is nothing when no refresh was started", () => {
    expect(restorableCatalog(undefined, "source-a")).toBeUndefined();
  });
});
