import { describe, expect, it } from "vitest";
import { catalogMissingNotice, streamsFromSavedState } from "../../lib/shared/saved-state-streams";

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

// Without a catalog the page says why, and "No state is saved" only when the state was read and came back empty. A failed read
// leaves the state empty too, and saying then that nothing is saved would hide cursors that exist.
describe("the notice of the Saved State page without a catalog", () => {
  const message = "The connector catalog has not been loaded yet.";

  it("says no state is saved when the state was read and is empty", () => {
    const text = catalogMissingNotice({ message, streamCount: 0, stateError: undefined });
    expect(text).toContain("The saved state is shown without it.");
    expect(text).toContain("No state is saved.");
  });

  it("does not say it when the state was read and has streams", () => {
    expect(catalogMissingNotice({ message, streamCount: 2, stateError: undefined })).not.toContain("No state is saved");
  });

  it("says the state could not be loaded, with the reason, and never that nothing is saved", () => {
    const text = catalogMissingNotice({ message, streamCount: 0, stateError: "Failed to load state: timeout" });
    expect(text).not.toContain("No state is saved");
    expect(text).not.toContain("is shown without it");
    expect(text).toContain("Failed to load state: timeout");
  });
});
