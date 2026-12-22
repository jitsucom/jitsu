import type { Dayjs } from "dayjs";

/**
 * The `expiresAt` part of a key edit: the end of the picked day, or null for no expiry, sent on every save as the
 * editor always did.
 *
 * A CLI key has a maximum expiry. A day the user picked past that limit is sent as the limit. When the picker was
 * not used and the stored day lies past the limit (a key at its limit, or an older key past it), nothing is sent and
 * the stored expiry stays as it is. A same-day pick within the limit is sent as usual. A CLI key with no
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
  if (cli?.limit && endOfDay.isAfter(cli.limit)) {
    // A date the user did not pick is the stored expiry; leave it as it is rather than clamp it, which for a key
    // already past its limit would end it on a rename.
    return touched ? { expiresAt: cli.limit.toDate() } : {};
  }
  return { expiresAt: endOfDay.toDate() };
}
