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
 * sent a secret in the body, and logs are read by more people and kept longer, so: the request body is replaced by a marker, and a
 * validation error keeps only the code and the path of each issue (the message of an enum issue repeats the value it refused).
 */
export function loggableResponseObject(responseObject: unknown): unknown {
  if (!responseObject || typeof responseObject !== "object") return responseObject;
  const { body, zodError, ...rest } = responseObject as Record<string, any>;
  const out: Record<string, unknown> = { ...rest };
  if (body !== undefined) out.body = "[not logged]";
  if (zodError !== undefined) {
    out.zodError = (Array.isArray(zodError?.issues) ? zodError.issues : []).map((i: any) => ({
      code: i?.code,
      path: i?.path,
    }));
  }
  return out;
}
