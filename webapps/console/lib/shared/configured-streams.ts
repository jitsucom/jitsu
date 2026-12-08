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

/**
 * The table shown for a stream when the catalog is missing. The default name depends on the catalog (the stream's namespace and
 * table name template), so only a name saved with the sync is known.
 */
export function savedTableName(
  options: {
    streams?: Record<string, { table_name?: string } | undefined>;
    disabledStreams?: Record<string, { table_name?: string } | undefined>;
  },
  streamKey: string
): string {
  return options.streams?.[streamKey]?.table_name ?? options.disabledStreams?.[streamKey]?.table_name ?? "";
}

/** A catalog that was on screen when a refresh started, and the source it belongs to. */
export type CatalogBackup = { serviceId: string; catalog: any };

/** The catalog to put back after a failed refresh: only the one that belongs to the source being edited now. */
export function restorableCatalog(backup: CatalogBackup | undefined, serviceId: string | undefined): any | undefined {
  return backup && backup.serviceId === serviceId ? backup.catalog : undefined;
}
