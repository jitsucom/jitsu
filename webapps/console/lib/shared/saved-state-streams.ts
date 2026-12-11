/** A stream as the Saved State page draws it: the fields of a catalog stream that the page reads. */
export type SavedStateStream = {
  name: string;
  namespace?: string;
  supported_sync_modes: string[];
  source_defined_cursor?: boolean;
};

/**
 * The streams the Saved State page lists when the connector catalog is not available (a viewer who cannot start the discover job
 * and no catalog is cached). The page keys its state by `<namespace>.<name>`, or by the name when there is no namespace, and the
 * key is all that is known without the catalog: it is shown whole as the name, with no sync modes.
 */
export function streamsFromSavedState(state: Record<string, unknown> | undefined): SavedStateStream[] {
  return Object.keys(state ?? {})
    .sort()
    .map(name => ({ name, supported_sync_modes: [] }));
}

/**
 * The line the Saved State page shows when the catalog is missing. When the state could not be read either, the page has
 * nothing to draw, and it says so instead of claiming that nothing is saved.
 */
export function catalogMissingNotice(opts: {
  message: string;
  streamCount: number;
  stateError: string | undefined;
}): string {
  if (opts.stateError) {
    return `${opts.message} ${opts.stateError}`;
  }
  return `${opts.message} The saved state is shown without it.${opts.streamCount === 0 ? " No state is saved." : ""}`;
}
