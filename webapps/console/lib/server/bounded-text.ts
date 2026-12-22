/**
 * Connector output can be tens of megabytes. Text that came from a connector (check, discover and spec errors,
 * task errors, task logs, alert descriptions) is bounded before it is returned or sent anywhere, including rows
 * stored before the sync controller and sidecar started bounding it on write. Same limits and same result as the
 * Go side (jitsubase/utils.TruncateUTF8), so a value bounded on write is returned unchanged.
 */
export const MAX_CONNECTOR_TEXT_BYTES = 2048;
export const MAX_LOG_LINE_BYTES = 4096;
/**
 * Alert text composed by the console: a summary, a capped list of names, and one connector error bounded to
 * MAX_CONNECTOR_TEXT_BYTES. Each part has its own budget, so a composed alert always fits and is never cut again.
 */
export const MAX_ALERT_TEXT_BYTES = 4096;
/** Log levels are short words; rows stored before the sidecar normalized them may hold anything. */
export const MAX_LOG_LEVEL_BYTES = 16;

const truncationNote = (dropped: number) => ` … [truncated ${dropped} bytes]`;

/**
 * Cuts `s` so that the result, including a note of how many bytes were dropped, is at most `maxBytes` of UTF-8.
 * Applying it again changes nothing. Non-strings pass through.
 */
export function boundText<T extends string | null | undefined>(s: T, maxBytes = MAX_CONNECTOR_TEXT_BYTES): T {
  if (typeof s !== "string") {
    return s;
  }
  // A UTF-16 code unit is never shorter than one UTF-8 byte, so only a string this short can already fit.
  if (s.length <= maxBytes && Buffer.byteLength(s) <= maxBytes) {
    return s;
  }
  const total = Buffer.byteLength(s);
  // The note is never longer than when every byte is dropped. If even that cannot fit, cut the text alone.
  const noteFits = Buffer.byteLength(truncationNote(total)) <= maxBytes;
  const budget = noteFits ? maxBytes - Buffer.byteLength(truncationNote(total)) : Math.max(0, maxBytes);
  let kept = s.slice(0, budget);
  while (Buffer.byteLength(kept) > budget) {
    kept = kept.slice(0, kept.length - Math.max(1, Math.ceil((Buffer.byteLength(kept) - budget) / 4)));
  }
  // Never end on the first half of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(kept)) {
    kept = kept.slice(0, -1);
  }
  return (noteFits ? kept + truncationNote(total - Buffer.byteLength(kept)) : kept) as T;
}

/**
 * Bounds the connector text of a sync task row. `error` is free text. `description` holds the per-stream statistics
 * as JSON (read by task history, the sync list and alerts), so only each stream's `error` is bounded and the JSON
 * stays valid; a description that is not JSON is bounded as text.
 */
export function boundTaskText<T extends { error?: string | null; description?: string | null }>(task: T): T {
  return { ...task, error: boundText(task.error), description: boundStatsDescription(task.description) };
}

function boundStatsDescription<T extends string | null | undefined>(description: T): T {
  if (typeof description !== "string" || !description) {
    return description;
  }
  let stats: unknown;
  try {
    stats = JSON.parse(description);
  } catch (e) {
    return boundText(description);
  }
  if (!stats || typeof stats !== "object" || Array.isArray(stats)) {
    return boundText(description);
  }
  let changed = false;
  for (const stream of Object.values(stats as Record<string, any>)) {
    if (stream && typeof stream === "object" && typeof stream.error === "string") {
      const bounded = boundText(stream.error);
      if (bounded !== stream.error) {
        stream.error = bounded;
        changed = true;
      }
    }
  }
  return (changed ? JSON.stringify(stats) : description) as T;
}
