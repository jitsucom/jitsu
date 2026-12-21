import { ApiError } from "../shared/errors";
import { isEEAvailable } from "./ee";

// Keep Cloud's connector repositories within syncctl's SYNC_ALLOWED_IMAGE_PREFIXES.
// Match full source names and a single tag. The controller still enforces its
// own deployment policy immediately before creating resources.
const sourceRepository = /^(?:airbyte|jitsucom)\/source-[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const linearRepository = "gcr.io/linear-public-registry/linear-airbyte-source";
const imageTag = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export function assertConnectorImageAllowed(image: { package: unknown; version: unknown }) {
  if (!isEEAvailable()) return;
  if (
    typeof image.package !== "string" ||
    !(sourceRepository.test(image.package) || image.package === linearRepository) ||
    typeof image.version !== "string" ||
    !imageTag.test(image.version)
  ) {
    throw new ApiError("Connector image is not allowed.", { status: 403 });
  }
}
