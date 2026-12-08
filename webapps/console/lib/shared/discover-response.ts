/** What a response of `sources/discover` means to a page that shows the catalog. */
export type DiscoverOutcome =
  | { kind: "noCatalog"; message: string }
  | { kind: "error"; error: any }
  | { kind: "catalog"; catalog: any }
  | { kind: "pending" };

export const NO_CATALOG_DEFAULT_MESSAGE = "The connector catalog has not been loaded yet.";

export function classifyDiscoverResponse(res: any): DiscoverOutcome {
  if (res?.noCatalog) {
    return { kind: "noCatalog", message: res.error || NO_CATALOG_DEFAULT_MESSAGE };
  }
  if (typeof res?.error !== "undefined") {
    return { kind: "error", error: res.error };
  }
  if (res?.ok) {
    return { kind: "catalog", catalog: res.catalog };
  }
  return { kind: "pending" };
}
