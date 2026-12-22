import { describe, expect, it } from "vitest";
import dayjs from "dayjs";
import { expiryEdit } from "../../lib/key-expiry-edit";
import { cliKeyExpiryLimit, CLI_KEY_MAX_LIFETIME_DAYS } from "../../lib/shared/cli-key-lifetime";

// JITSU-377: what the key editor sends for the expiry, and the CLI key limit it is held to.

describe("expiryEdit for ordinary keys: unchanged from before", () => {
  it("sends the picked date on every save, so any same-day pick restores an expired key", () => {
    const today9am = dayjs().startOf("day").hour(9);
    const midnight = dayjs().startOf("day");
    // A key that expired at 9 a.m. or at local midnight today: saving with today picked keeps it until end of day,
    // whether or not the picker reported a change.
    for (const touched of [false, true]) {
      expect(expiryEdit(today9am, touched)).toEqual({ expiresAt: today9am.endOf("day").toDate() });
      expect(expiryEdit(midnight, touched)).toEqual({ expiresAt: midnight.endOf("day").toDate() });
      expect(expiryEdit(null, touched)).toEqual({ expiresAt: null });
    }
  });
});

describe("expiryEdit for CLI keys", () => {
  const limit = dayjs("2027-02-20T10:15:00Z");

  it("sends nothing when the picker was not used, so renaming a key at its limit cannot fail", () => {
    expect(expiryEdit(dayjs(limit), false, { limit })).toEqual({});
  });

  it("sends the exact limit for its last allowed day and the end of an earlier day", () => {
    expect(expiryEdit(dayjs(limit).hour(3), true, { limit })).toEqual({ expiresAt: limit.toDate() });
    const earlier = dayjs("2027-02-10T09:00:00Z");
    expect(expiryEdit(earlier, true, { limit })).toEqual({ expiresAt: earlier.endOf("day").toDate() });
  });

  it("caps at the limit even without a known creation time", () => {
    const picked = dayjs("2027-02-10T09:00:00Z");
    expect(expiryEdit(picked, true, {})).toEqual({ expiresAt: picked.endOf("day").toDate() });
    expect(expiryEdit(picked, false, {})).toEqual({});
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
