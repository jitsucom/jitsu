import { describe, expect, it, vi } from "vitest";
import { getServerEnv } from "../../lib/server/serverEnv";
import { authorizeSyncctl } from "../../lib/server/syncctl-auth";

describe("syncctl authentication", () => {
  it("accepts both keys during rotation and sends only the first one", () => {
    vi.stubEnv("SYNCCTL_AUTH_KEY", "retired");
    for (const [list, primary] of [
      ["old, new", "old"],
      ["new,old", "new"],
    ]) {
      vi.stubEnv("SYNCCTL_AUTH_KEYS", list);
      const env = getServerEnv();
      expect(env.SYNCCTL_AUTH_KEY).toBe(primary);
      for (const key of ["old", "new"]) expect(authorizeSyncctl(`Bearer ${key}`, env.SYNCCTL_AUTH_KEYS)).toBe(true);
      for (const key of ["retired", list, "wrong"])
        expect(authorizeSyncctl(`Bearer ${key}`, env.SYNCCTL_AUTH_KEYS)).toBe(false);
    }
    vi.stubEnv("SYNCCTL_AUTH_KEYS", "new");
    expect(authorizeSyncctl("Bearer old", getServerEnv().SYNCCTL_AUTH_KEYS)).toBe(false);
  });

  it("keeps an existing single key intact even if it contains a comma", () => {
    vi.stubEnv("SYNCCTL_AUTH_KEYS", undefined);
    vi.stubEnv("SYNCCTL_AUTH_KEY", "one,two");
    const env = getServerEnv();
    expect(env.SYNCCTL_AUTH_KEY).toBe("one,two");
    expect(authorizeSyncctl("Bearer one,two", env.SYNCCTL_AUTH_KEYS)).toBe(true);
    expect(authorizeSyncctl("Bearer one", env.SYNCCTL_AUTH_KEYS)).toBe(false);
  });

  it("requires exact bearer authentication except on legacy routes", () => {
    const keys = ["private"];
    expect(authorizeSyncctl("Bearer private", keys)).toBe(true);
    for (const actual of [undefined, "", "private", "Bearer privatE", "Bearer private ", "Bearer "])
      expect(authorizeSyncctl(actual, keys)).toBe(false);
    expect(authorizeSyncctl("private", keys, { allowRaw: true })).toBe(true);
    expect(authorizeSyncctl("Bearer private", undefined)).toBe(false);
    expect(authorizeSyncctl("Bearer ", [""])).toBe(false);
  });

  it.each(["", "  ", ",", "private, ", ",private", "private,,new"])("rejects empty list entries", value => {
    vi.stubEnv("SYNCCTL_AUTH_KEYS", value);
    expect(() => getServerEnv()).toThrow(/SYNCCTL_AUTH_KEYS/);
  });
});
