import { describe, expect, it } from "vitest";
import { streamsFromSyncOptions } from "../../lib/shared/configured-streams";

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
