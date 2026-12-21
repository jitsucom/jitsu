/**
 * Connector output can be tens of megabytes. Text that came from a connector (check, discover and spec errors,
 * task errors, task logs, alert descriptions) is bounded before it is returned or sent anywhere, including rows
 * stored before the sync controller and sidecar started bounding it on write. Same limits as there.
 */
export const MAX_CONNECTOR_TEXT_BYTES = 2048;
export const MAX_LOG_LINE_BYTES = 4096;

/** Cuts `s` to at most `maxBytes` of UTF-8 and notes how many bytes were dropped. Non-strings pass through. */
export function boundText<T extends string | null | undefined>(s: T, maxBytes = MAX_CONNECTOR_TEXT_BYTES): T {
  if (typeof s !== "string") {
    return s;
  }
  // A UTF-16 code unit is never shorter than one UTF-8 byte, so only a string this short can already fit.
  if (s.length <= maxBytes && Buffer.byteLength(s) <= maxBytes) {
    return s;
  }
  let kept = s.slice(0, maxBytes);
  while (Buffer.byteLength(kept) > maxBytes) {
    kept = kept.slice(0, kept.length - Math.max(1, Math.ceil((Buffer.byteLength(kept) - maxBytes) / 4)));
  }
  // Never end on the first half of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(kept)) {
    kept = kept.slice(0, -1);
  }
  return `${kept} … [truncated ${Buffer.byteLength(s) - Buffer.byteLength(kept)} bytes]` as T;
}

/** Bounds the free-text fields of a sync task row. */
export function boundTaskText<T extends { error?: string | null; description?: string | null }>(task: T): T {
  return { ...task, error: boundText(task.error), description: boundText(task.description) };
}
