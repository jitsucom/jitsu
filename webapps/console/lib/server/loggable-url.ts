/**
 * A request URL that is safe to write to a log or an error message: the path
 * only, without the query string or the fragment. The query can carry a
 * credential (`__unsafe_token=…`, an invitation token, an OAuth `code`), and
 * logs are read by more people and kept longer than the request was.
 */
export function loggableUrl(url: string | undefined): string {
  if (!url) return "";
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/**
 * The `responseObject` of an API error as it may be written to a log. The same object is sent back to the caller, who may have
 * sent a secret in the body, and logs are read by more people and kept longer, so: the request body and an object that was being
 * validated are replaced by a marker, and a validation error (under any key) keeps only the code and the path of each issue, because
 * the message of an enum issue repeats the value it refused.
 */
export function loggableResponseObject(responseObject: unknown): unknown {
  if (!responseObject || typeof responseObject !== "object") return responseObject;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(responseObject as Record<string, any>)) {
    if (key === "body" || key === "object") {
      if (value !== undefined) out[key] = "[not logged]";
    } else if (Array.isArray(value?.issues)) {
      out[key] = value.issues.map((i: any) => ({ code: i?.code, path: i?.path }));
    } else {
      out[key] = value;
    }
  }
  return out;
}
