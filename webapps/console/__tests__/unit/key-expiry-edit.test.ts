import { describe, expect, it } from "vitest";
import dayjs from "dayjs";
import { expiryEdit } from "../../lib/key-expiry-edit";
import { cliKeyExpiryLimit, CLI_KEY_MAX_LIFETIME_DAYS } from "../../lib/shared/cli-key-lifetime";

// JITSU-377: what the key editor sends for the expiry, and the CLI key limit it is held to.

describe("expiryEdit", () => {
  const today9am = dayjs().startOf("day").hour(9);

  it("sends no expiry when the date picker was not used, so a rename cannot rewrite it", () => {
    expect(expiryEdit(today9am, false, undefined)).toEqual({});
    expect(expiryEdit(null, false, undefined)).toEqual({});
    expect(expiryEdit(today9am, false, today9am.add(1, "day"))).toEqual({});
  });

  it("honours an explicit pick of the same day as the stored expiry: the end of that day", () => {
    // A key that expired at 9 a.m. today: picking today again keeps it working until the end of today.
    expect(expiryEdit(today9am, true, undefined)).toEqual({ expiresAt: today9am.endOf("day").toDate() });
  });

  it("sends null when the date is cleared, and the end of a newly picked day", () => {
    expect(expiryEdit(null, true, undefined)).toEqual({ expiresAt: null });
    const picked = dayjs("2027-02-01T09:00:00Z");
    expect(expiryEdit(picked, true, undefined)).toEqual({ expiresAt: picked.endOf("day").toDate() });
  });

  it("sends a CLI key's exact limit when its last allowed day is picked", () => {
    const limit = dayjs("2027-02-20T10:15:00Z");
    expect(expiryEdit(dayjs(limit).hour(3), true, limit)).toEqual({ expiresAt: limit.toDate() });
    const earlier = dayjs("2027-02-10T09:00:00Z");
    expect(expiryEdit(earlier, true, limit)).toEqual({ expiresAt: earlier.endOf("day").toDate() });
  });
});

describe("cliKeyExpiryLimit", () => {
  it("is exactly the maximum lifetime in elapsed time, across a daylight-saving change", () => {
    // 20 Feb to 21 May spans the March daylight-saving change in most zones; the test runs under several TZ values.
    for (const created of ["2026-02-20T12:00:00Z", "2026-08-10T12:00:00Z", "2026-12-31T23:59:59Z"]) {
      const c = new Date(created);
      expect(cliKeyExpiryLimit(c).getTime() - c.getTime()).toBe(CLI_KEY_MAX_LIFETIME_DAYS * 24 * 60 * 60 * 1000);
    }
  });
});
