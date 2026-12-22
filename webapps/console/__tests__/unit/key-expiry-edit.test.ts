import { describe, expect, it } from "vitest";
import dayjs from "dayjs";
import { expiryEdit } from "../../lib/key-expiry-edit";
import { cliKeyExpiryLimit, CLI_KEY_MAX_LIFETIME_DAYS } from "../../lib/shared/cli-key-lifetime";

// JITSU-377: what the key editor sends for the expiry, and the CLI key limit it is held to.

describe("expiryEdit", () => {
  const current = dayjs("2027-03-10T14:30:00Z");

  it("sends no expiry when the date was not changed, so a rename cannot rewrite it", () => {
    expect(expiryEdit(current, current, undefined)).toEqual({});
    expect(expiryEdit(current, dayjs(current).hour(1), undefined)).toEqual({});
    expect(expiryEdit(null, null, undefined)).toEqual({});
  });

  it("sends null when the date is cleared, and the end of a newly picked day", () => {
    expect(expiryEdit(current, null, undefined)).toEqual({ expiresAt: null });
    const picked = dayjs("2027-02-01T09:00:00Z");
    expect(expiryEdit(current, picked, undefined)).toEqual({ expiresAt: picked.endOf("day").toDate() });
  });

  it("sends a CLI key's exact limit when its last allowed day is picked", () => {
    const limit = dayjs("2027-02-20T10:15:00Z");
    const lastDay = dayjs(limit).hour(3);
    expect(expiryEdit(current, lastDay, limit)).toEqual({ expiresAt: limit.toDate() });
    const earlier = dayjs("2027-02-10T09:00:00Z");
    expect(expiryEdit(current, earlier, limit)).toEqual({ expiresAt: earlier.endOf("day").toDate() });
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
