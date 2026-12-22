import type { Dayjs } from "dayjs";

/**
 * The `expiresAt` part of a key edit. A picked date means the end of that day; a cleared one means no expiry.
 *
 * Ordinary keys behave as the editor always did: the picked date is sent on every save.
 *
 * CLI keys have a maximum expiry, so a save that only renames a key sitting at its limit must not resend a later
 * end-of-day timestamp: for them the expiry is sent only when the date picker was used (`touched`), and the last
 * allowed day is sent as the exact limit.
 */
export function expiryEdit(
  picked: Dayjs | null,
  touched: boolean,
  cli?: { limit?: Dayjs }
): { expiresAt?: Date | null } {
  if (cli && !touched) {
    return {};
  }
  if (!picked) {
    return { expiresAt: null };
  }
  const endOfDay = picked.endOf("day");
  return { expiresAt: (cli?.limit && endOfDay.isAfter(cli.limit) ? cli.limit : endOfDay).toDate() };
}
