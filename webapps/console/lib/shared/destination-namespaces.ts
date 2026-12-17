// The destination schemas (namespaces) a sync writes to, as the sync editor previews them.

const SOURCE_NAMESPACE = "${SOURCE_NAMESPACE}";

/**
 * The namespaces the destination will get from the namespace template of the sync, or `undefined` when they cannot be
 * told. The macro `${SOURCE_NAMESPACE}` stands for the namespace of each stream of the source catalog: with that catalog
 * missing (an analyst opens a sync whose catalog is not cached) the macro would be replaced by an empty string and the
 * preview would show a schema the sync does not write to (`_reporting` for `${SOURCE_NAMESPACE}_reporting`).
 */
export function destinationNamespacesOf(opts: {
  /** the namespace template of the sync options */
  namespace: string | undefined;
  /** the namespaces of the streams of the catalog (empty when the source has none, or the catalog is missing) */
  sourceNamespaces: string[];
  /** the namespace the destination uses when the template gives none */
  defaultNamespace: string | undefined;
  catalogMissing: boolean;
}): string[] | undefined {
  if (opts.catalogMissing && !!opts.namespace?.includes(SOURCE_NAMESPACE)) {
    return undefined;
  }
  return (opts.sourceNamespaces.length > 0 ? opts.sourceNamespaces : [""])
    .map(ns => (opts.namespace ? opts.namespace.replaceAll(SOURCE_NAMESPACE, ns ?? "") : ""))
    .map(ns => ns?.trim())
    .map(ns => ns || opts.defaultNamespace || "")
    .filter(ns => ns !== "")
    .filter((ns, index, all) => all.indexOf(ns) === index);
}
