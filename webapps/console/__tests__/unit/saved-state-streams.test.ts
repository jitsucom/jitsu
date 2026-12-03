import { describe, expect, it } from "vitest";
import { streamsFromSavedState } from "../../lib/shared/saved-state-streams";

// The Saved State page draws one row per stream of the connector catalog. A viewer who cannot start the discover job gets no
// catalog on a cold cache, and the page then lists the streams that have a saved state.

describe("the streams of the Saved State page without a catalog", () => {
  it("lists one stream per saved state, by its key and in order, with no sync modes", () => {
    expect(streamsFromSavedState({ "public.users": "{}", issues: '{"cursor":"1"}', "a.b": "{}" })).toEqual([
      { name: "a.b", supported_sync_modes: [] },
      { name: "issues", supported_sync_modes: [] },
      { name: "public.users", supported_sync_modes: [] },
    ]);
  });

  it("lists nothing when nothing is saved, or the state is not loaded yet", () => {
    expect(streamsFromSavedState({})).toEqual([]);
    expect(streamsFromSavedState(undefined)).toEqual([]);
  });

  // The page reads `supported_sync_modes.includes(...)` on every stream it draws
  it("gives every stream what the page reads, so drawing it cannot throw", () => {
    for (const stream of streamsFromSavedState({ issues: "{}" })) {
      expect(stream.supported_sync_modes.includes("incremental")).toBe(false);
      expect(stream.namespace).toBeUndefined();
    }
  });
});
