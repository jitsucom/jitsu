/** A stream as the sync editor draws it: the fields of a catalog stream that the editor reads. */
export type ConfiguredStream = {
  name: string;
  supported_sync_modes: string[];
  json_schema: { properties: Record<string, unknown> };
};

type SelectedStreams = Record<string, { sync_mode: string; cursor_field?: string[] } | undefined>;

/**
 * The streams the sync editor lists when the connector catalog is not available (a viewer who cannot start the discover job,
 * and no catalog is cached): the streams the sync is configured with, enabled or not.
 */
export function streamsFromSyncOptions(options: {
  streams?: SelectedStreams;
  disabledStreams?: SelectedStreams;
}): ConfiguredStream[] {
  // a stream enabled and disabled at once is listed as enabled: the editor draws the enabled settings over the disabled ones
  const configured = { ...options.disabledStreams, ...options.streams };
  return Object.keys(configured)
    .sort()
    .map(name => {
      const settings = configured[name];
      const mode = settings?.sync_mode ?? "full_refresh";
      const cursor = mode === "incremental" ? settings?.cursor_field?.[0] : undefined;
      return {
        name,
        supported_sync_modes: [mode],
        json_schema: { properties: cursor ? { [cursor]: {} } : {} },
      };
    });
}
