import { ApiError } from "../shared/errors";

/**
 * A connector package is a container image name: lowercase segments of letters, digits, `.`, `_` and `-`, each starting
 * with a letter or digit, joined by `/` (`airbyte/source-stripe`, `gcr.io/linear-public-registry/linear-airbyte-source`).
 * Segments cannot start with a dot, so `..`, an empty segment, a query, a fragment, a port or an escape never pass. The
 * value ends up in the path of an outbound request, so it is checked before any lookup.
 */
const PACKAGE_ID = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){0,3}$/;

export function isValidPackageId(packageId: string): boolean {
  return packageId.length <= 255 && PACKAGE_ID.test(packageId);
}

/** Only airbyte connectors have versions to list. A rejected value is the caller's mistake, so it answers 400, not 500. */
export function assertConnectorPackage(type: string, packageId: string): void {
  if (type !== "airbyte") {
    throw new ApiError("Only airbyte is supported", { status: 400 });
  }
  if (!isValidPackageId(packageId)) {
    throw new ApiError("Invalid package", { status: 400 });
  }
}
