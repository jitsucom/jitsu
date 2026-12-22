import type { Dayjs } from "dayjs";

/**
 * The `expiresAt` part of a key edit: the end of the picked day, or null for no expiry, sent on every save as the
 * editor always did.
 *
 * A CLI key has a maximum expiry, so the end of the picked day is clamped to that limit: resaving a key that sits at
 * its limit sends the same limit back, and a same-day pick within the limit is sent as usual. A CLI key with no
 * stored expiry (an older key) sends null only if the user cleared the date; a plain rename leaves it alone, since
 * the API refuses a CLI key without an expiry.
 */
export function expiryEdit(
  picked: Dayjs | null,
  touched: boolean,
  cli?: { limit?: Dayjs }
): { expiresAt?: Date | null } {
  if (!picked) {
    return cli && !touched ? {} : { expiresAt: null };
  }
  const endOfDay = picked.endOf("day");
  return { expiresAt: (cli?.limit && endOfDay.isAfter(cli.limit) ? cli.limit : endOfDay).toDate() };
}
