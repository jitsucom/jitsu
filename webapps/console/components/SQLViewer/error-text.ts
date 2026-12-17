/**
 * The text the SQL viewer shows for a failed query. A production 500 answers `{ error: "internal_error", message, requestId }`,
 * where the message carries the reference a user quotes when reporting it, so the message comes first; `error` alone would
 * show only "internal_error". Other failures keep their old text: the `error` of the answer, then the error itself.
 */
export function queryErrorText(error: any): string {
  const response = error?.response;
  if (response && typeof response === "object") {
    if (typeof response.message === "string" && response.message) return response.message;
    if (typeof response.error === "string" && response.error) return response.error;
  }
  return `${error}`;
}
