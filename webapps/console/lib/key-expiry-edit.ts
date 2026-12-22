import type { Dayjs } from "dayjs";

/**
 * The `expiresAt` part of a key edit. It is sent only when the picked date differs from the key's current expiry
 * day, so renaming a key never rewrites its expiry. A picked date means the end of that day; for a key with a
 * maximum expiry (a CLI key), the last allowed day is sent as that exact limit rather than the end of the day.
 */
export function expiryEdit(current: Dayjs | null, picked: Dayjs | null, limit?: Dayjs): { expiresAt?: Date | null } {
  const changed = (picked === null) !== (current === null) || (!!picked && !!current && !picked.isSame(current, "day"));
  if (!changed) {
    return {};
  }
  if (!picked) {
    return { expiresAt: null };
  }
  const endOfDay = picked.endOf("day");
  return { expiresAt: (limit && endOfDay.isAfter(limit) ? limit : endOfDay).toDate() };
}
