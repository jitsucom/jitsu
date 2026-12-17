import { describe, expect, it } from "vitest";
import { destinationNamespacesOf } from "../../lib/shared/destination-namespaces";

// JITSU-287: an analyst opens a sync whose catalog is not cached. The editor then has no source namespaces, and the preview of
// the destination schema must not show a name built from a macro that has nothing to stand for.

const base = { defaultNamespace: "public", catalogMissing: false };

describe("the destination namespaces of a sync", () => {
  it("replaces the macro with the namespace of each stream of the catalog", () => {
    expect(
      destinationNamespacesOf({ ...base, namespace: "${SOURCE_NAMESPACE}_reporting", sourceNamespaces: ["a", "b"] })
    ).toEqual(["a_reporting", "b_reporting"]);
  });

  it("lists one namespace once", () => {
    expect(destinationNamespacesOf({ ...base, namespace: "fixed", sourceNamespaces: ["a", "b"] })).toEqual(["fixed"]);
  });

  it("falls back to the namespace of the destination when the template gives none", () => {
    expect(destinationNamespacesOf({ ...base, namespace: "", sourceNamespaces: [] })).toEqual(["public"]);
    expect(destinationNamespacesOf({ ...base, namespace: undefined, sourceNamespaces: ["a"] })).toEqual(["public"]);
  });

  it("with the catalog loaded and a source that has no namespaces, the macro is empty, as the sidecar does", () => {
    expect(
      destinationNamespacesOf({ ...base, namespace: "${SOURCE_NAMESPACE}_reporting", sourceNamespaces: [] })
    ).toEqual(["_reporting"]);
  });

  it("cannot be told when the template needs the namespaces of a catalog that is missing", () => {
    expect(
      destinationNamespacesOf({
        ...base,
        namespace: "${SOURCE_NAMESPACE}_reporting",
        sourceNamespaces: [],
        catalogMissing: true,
      })
    ).toBeUndefined();
  });

  it("can still be told with the catalog missing when the template does not use the macro", () => {
    expect(
      destinationNamespacesOf({ ...base, namespace: "fixed", sourceNamespaces: [], catalogMissing: true })
    ).toEqual(["fixed"]);
    expect(destinationNamespacesOf({ ...base, namespace: "", sourceNamespaces: [], catalogMissing: true })).toEqual([
      "public",
    ]);
  });
});
