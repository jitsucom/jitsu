import type { Dayjs } from "dayjs";

/**
 * The `expiresAt` part of a key edit. It is sent only when the user used the date picker (`touched`), so saving a
 * new name never rewrites the expiry, while an explicit choice is honoured even when it is the same day as the stored
 * expiry (picking today again restores an expired key until the end of today). A picked date means the end of that
 * day; for a key with a maximum expiry (a CLI key), the last allowed day is sent as that exact limit.
 */
export function expiryEdit(picked: Dayjs | null, touched: boolean, limit?: Dayjs): { expiresAt?: Date | null } {
  if (!touched) {
    return {};
  }
  if (!picked) {
    return { expiresAt: null };
  }
  const endOfDay = picked.endOf("day");
  return { expiresAt: (limit && endOfDay.isAfter(limit) ? limit : endOfDay).toDate() };
}
