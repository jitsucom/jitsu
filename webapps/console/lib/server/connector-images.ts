import { ApiError } from "../shared/errors";
import { getServerEnv } from "./serverEnv";

const imageTag = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const component = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const registry = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[0-9]+)?$/i;

// Use the same canonical repository for grants, denials and requests. A short
// Docker Hub name like "alpine" refers to docker.io/library/alpine.
function repository(name: string): string | undefined {
  const path = name.split("/");
  const first = path[0];
  const qualified = path.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  let host = qualified ? path.shift()!.toLowerCase() : "docker.io";
  if (!registry.test(host) || !path.every(part => component.test(part))) return;
  if (host === "index.docker.io") host = "docker.io";
  if (host === "docker.io" && path.length === 1) path.unshift("library");
  return host + "/" + path.join("/");
}

function entries(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
}

function deniedRepository(entry: string) {
  // A deny applies to every version. Preserve registry ports when dropping a tag.
  const name = entry
    .toLowerCase()
    .split("@")[0]
    .replace(/:[^/]+$/, "");
  return repository(name);
}

// Build once per catalog request. A trailing slash grants a namespace.
// A full repository (e.g. an external connector) grants only that repository.
export function connectorImagePolicy() {
  const { EE_CONNECTION, SYNC_ALLOWED_IMAGE_PREFIXES, SYNC_DENIED_IMAGES } = getServerEnv();
  const requireGrant = Boolean(EE_CONNECTION || SYNC_ALLOWED_IMAGE_PREFIXES?.trim());
  const denied = new Set(entries(SYNC_DENIED_IMAGES).map(deniedRepository));
  const restricted = requireGrant || denied.size > 0;
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of entries(SYNC_ALLOWED_IMAGE_PREFIXES)) {
    if (entry.endsWith("/")) {
      const prefix = entry.toLowerCase().replace(/^index\.docker\.io\//, "docker.io/");
      const first = prefix.split("/")[0];
      prefixes.push(/[.:]/.test(first) || first === "localhost" ? prefix : "docker.io/" + prefix);
    } else {
      const repo = repository(entry);
      if (repo) exact.add(repo);
    }
  }
  function allowsPackage(pkg: unknown): boolean {
    if (!restricted) return true;
    const repo = typeof pkg === "string" && repository(pkg);
    if (!repo || denied.has(repo)) return false;
    return !requireGrant || exact.has(repo) || prefixes.some(prefix => repo.startsWith(prefix));
  }
  return { allowsPackage, restricted };
}

export function assertConnectorImageAllowed(image: unknown) {
  const { allowsPackage, restricted } = connectorImagePolicy();
  if (!restricted) return;
  const ref = image as { package?: unknown; version?: unknown } | null;
  if (!allowsPackage(ref?.package) || typeof ref?.version !== "string" || !imageTag.test(ref.version)) {
    throw new ApiError("Connector image is not allowed.", { status: 403 });
  }
}
