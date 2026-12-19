import type { AnyEvent } from "@jitsu/protocols/functions";
import { getLog } from "juava";
import { parse as semverParse } from "semver";
import * as jsondiffpatch from "jsondiffpatch";
import isEqual from "lodash/isEqual";

const log = getLog("functions-server");
const unsupportedEdit = new Error("Skipping device event because a transform changed an existing reserved field");
const jsondiffpatchInstance = jsondiffpatch.create({
  omitRemovedValues: true,
  propertyFilter(name, { left, right }) {
    if (name !== "__proto__" && name !== "_t") return true;
    // A skipped redaction would make the SDK forward the original value.
    const before = Object.getOwnPropertyDescriptor(left, name);
    const after = Object.getOwnPropertyDescriptor(right, name);
    if (before && (!after?.enumerable || !isEqual(before.value, after.value))) {
      throw unsupportedEdit;
    }
    return false;
  },
});

// Apply edits to the browser's event. Even a large delta is preferable to
// sending the full enriched event, which can include IP and captured headers.
export function mapDiff(originalEvent: AnyEvent, newEvents?: AnyEvent[]) {
  if (!newEvents?.length) return [];

  const library = originalEvent.context?.library;
  const supportsDiff = library?.name === "@jitsu/js" && (semverParse(library.version)?.major ?? 0) >= 2;
  return newEvents.flatMap(e => {
    if (isEqual(originalEvent, e)) return "same";
    if (!supportsDiff) return e;

    try {
      const diff = jsondiffpatchInstance.diff(originalEvent, e);
      return diff ? { __diff: diff } : "same";
    } catch (err) {
      if (err !== unsupportedEdit) throw err;
      log.atWarn().log(unsupportedEdit.message);
      return [];
    }
  });
}
