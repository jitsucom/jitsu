import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowVerifyAttempt,
  verifyLimiterKeyCount,
  candidateNames,
  challengeHost,
  challengeRecords,
  challengeValue,
  checkOwnership,
  normalizeName,
  verificationActive,
  verificationEnforced,
  verificationKeys,
  verificationMode,
  type TxtResolver,
} from "../../lib/server/domain-verification";

// JITSU-304: the TXT proof of domain ownership. The resolver is injected, so nothing here touches the network.

afterEach(() => vi.unstubAllEnvs());

/** A resolver over a table of host -> records (each record is the list of its strings), counting lookups. */
function dnsOf(table: Record<string, string[][] | Error>) {
  const lookups: string[] = [];
  const resolver: TxtResolver = async host => {
    lookups.push(host);
    const answer = table[host];
    if (answer instanceof Error) throw answer;
    if (!answer) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return answer;
  };
  return { resolver, lookups };
}
const KEY = "key-one";
const W = "workspace-A";

describe("challengeValue", () => {
  const value = challengeValue(KEY, W, "t.example.com");

  it("is a prefix and 43 URL-safe characters, stable for the same input", () => {
    expect(value).toMatch(/^jitsu-domain-verification=[A-Za-z0-9_-]{43}$/);
    expect(challengeValue(KEY, W, "t.example.com")).toBe(value);
  });

  it("differs by name, by workspace and by key", () => {
    expect(challengeValue(KEY, W, "example.com")).not.toBe(value);
    expect(challengeValue(KEY, "workspace-B", "t.example.com")).not.toBe(value);
    expect(challengeValue("key-two", W, "t.example.com")).not.toBe(value);
  });

  it("does not show the workspace id or the key", () => {
    expect(value).not.toContain(W);
    expect(value).not.toContain(KEY);
  });

  it("treats upper case, spaces and a trailing dot as the same name", () => {
    expect(challengeValue(KEY, W, "  T.Example.COM. ")).toBe(value);
    expect(normalizeName("  T.Example.COM. ")).toBe("t.example.com");
    expect(challengeHost("T.Example.com.")).toBe("_jitsu-challenge.t.example.com");
  });
});

describe("candidateNames", () => {
  it("is the name and its ancestors, nearest first, never a single label", () => {
    expect(candidateNames("a.b.example.com")).toEqual(["a.b.example.com", "b.example.com", "example.com"]);
    expect(candidateNames("example.com")).toEqual(["example.com"]);
    expect(candidateNames("com")).toEqual([]);
    expect(candidateNames("")).toEqual([]);
  });

  it("gives nothing for wildcards, empty labels and over-long names, and caps the walk", () => {
    expect(candidateNames("*.example.com")).toEqual([]);
    expect(candidateNames("a..example.com")).toEqual([]);
    expect(candidateNames(`${"a".repeat(250)}.example.com`)).toEqual([]);
    expect(candidateNames("1.2.3.4.5.6.7.8.example.com")).toHaveLength(6);
  });
});

describe("checkOwnership", () => {
  const own = (name: string) => challengeValue(KEY, W, name);

  it("verifies when the record for the name itself is present, and says where it matched", async () => {
    const { resolver } = dnsOf({ "_jitsu-challenge.t.example.com": [[own("t.example.com")]] });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: [KEY] })).toEqual({
      verified: true,
      via: "t.example.com",
      value: own("t.example.com"),
    });
  });

  it("verifies a child through the record of its parent, looking at the name and every ancestor", async () => {
    const { resolver, lookups } = dnsOf({ "_jitsu-challenge.example.com": [[own("example.com")]] });
    const r = await checkOwnership(W, "a.b.example.com", { resolver, keys: [KEY] });
    expect(r).toMatchObject({ verified: true, via: "example.com" });
    expect(lookups).toEqual([
      "_jitsu-challenge.a.b.example.com",
      "_jitsu-challenge.b.example.com",
      "_jitsu-challenge.example.com",
    ]);
  });

  it("does not accept the value computed for the child when it is placed at the parent", async () => {
    const { resolver } = dnsOf({ "_jitsu-challenge.example.com": [[own("t.example.com")]] });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: [KEY] })).toEqual({ verified: false });
  });

  it("does not accept the value of another workspace, or one for a different name", async () => {
    const { resolver } = dnsOf({
      "_jitsu-challenge.t.example.com": [
        [challengeValue(KEY, "workspace-B", "t.example.com")],
        [own("other.example.com")],
      ],
    });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: [KEY] })).toEqual({ verified: false });
  });

  it("finds ours among other records, and joins a record that arrives in several strings", async () => {
    const mine = own("t.example.com");
    const { resolver } = dnsOf({
      "_jitsu-challenge.t.example.com": [
        ["unrelated"],
        [challengeValue(KEY, "workspace-B", "t.example.com")],
        [mine.slice(0, 20), mine.slice(20)],
      ],
    });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: [KEY] })).toMatchObject({ verified: true });
  });

  it("accepts a value made with any key of the list, so a rotation does not break proofs", async () => {
    const old = challengeValue("old-key", W, "t.example.com");
    const { resolver } = dnsOf({ "_jitsu-challenge.t.example.com": [[old]] });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: ["new-key", "old-key"] })).toMatchObject({
      verified: true,
      value: old,
    });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: ["new-key"] })).toEqual({ verified: false });
  });

  it("tolerates whitespace around the value but not a different case", async () => {
    const mine = own("t.example.com");
    expect(
      await checkOwnership(W, "t.example.com", {
        resolver: dnsOf({ "_jitsu-challenge.t.example.com": [[`  ${mine}\n`]] }).resolver,
        keys: [KEY],
      })
    ).toMatchObject({ verified: true });
    expect(
      await checkOwnership(W, "t.example.com", {
        resolver: dnsOf({ "_jitsu-challenge.t.example.com": [[mine.toUpperCase()]] }).resolver,
        keys: [KEY],
      })
    ).toEqual({ verified: false });
  });

  it("treats 'no such record' as not verified without an error, and a failing lookup as an error", async () => {
    const none = dnsOf({});
    expect(await checkOwnership(W, "t.example.com", { resolver: none.resolver, keys: [KEY] })).toEqual({
      verified: false,
    });
    expect(none.lookups).toHaveLength(2);
    const servfail = dnsOf({ "_jitsu-challenge.t.example.com": Object.assign(new Error("x"), { code: "ESERVFAIL" }) });
    const r = await checkOwnership(W, "t.example.com", { resolver: servfail.resolver, keys: [KEY] });
    expect(r).toEqual({ verified: false, error: "lookup of _jitsu-challenge.t.example.com failed: ESERVFAIL" });
  });

  it("still verifies at the parent when the name's own lookup failed", async () => {
    const { resolver } = dnsOf({
      "_jitsu-challenge.t.example.com": Object.assign(new Error("x"), { code: "ETIMEOUT" }),
      "_jitsu-challenge.example.com": [[own("example.com")]],
    });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: [KEY] })).toMatchObject({
      verified: true,
      via: "example.com",
    });
  });

  describe("when a lookup hangs", () => {
    const never = new Promise<string[][]>(() => {});
    const slow = (ms: number, records: string[][]) => new Promise<string[][]>(r => setTimeout(() => r(records), ms));

    it("uses what has arrived when the deadline passes: a proof at the parent wins over a hanging lookup of the name", async () => {
      const resolver: TxtResolver = async host =>
        host === "_jitsu-challenge.example.com" ? [[own("example.com")]] : never;
      const t = Date.now();
      const r = await checkOwnership(W, "t.example.com", { resolver, keys: [KEY], deadlineMs: 60 });
      expect(r).toMatchObject({ verified: true, via: "example.com" });
      expect(Date.now() - t).toBeGreaterThanOrEqual(55);
      expect(Date.now() - t).toBeLessThan(1000);
    });

    it("says the lookup timed out when nothing arrives, within the deadline", async () => {
      const t = Date.now();
      const r = await checkOwnership(W, "a.b.example.com", { resolver: () => never, keys: [KEY], deadlineMs: 60 });
      expect(r).toEqual({ verified: false, error: "the DNS lookup timed out" });
      expect(Date.now() - t).toBeLessThan(1000);
    });

    it("keeps a real lookup failure as the reason instead of the timeout", async () => {
      const resolver: TxtResolver = async host => {
        if (host === "_jitsu-challenge.example.com") throw Object.assign(new Error("x"), { code: "ESERVFAIL" });
        return never;
      };
      const r = await checkOwnership(W, "t.example.com", { resolver, keys: [KEY], deadlineMs: 60 });
      expect(r).toEqual({ verified: false, error: "lookup of _jitsu-challenge.example.com failed: ESERVFAIL" });
    });

    it("does not wait for the deadline when every lookup answers", async () => {
      const t = Date.now();
      const { resolver } = dnsOf({});
      await checkOwnership(W, "a.b.example.com", { resolver, keys: [KEY], deadlineMs: 5000 });
      expect(Date.now() - t).toBeLessThan(500);
    });

    it("the default deadline is 5 seconds", async () => {
      vi.useFakeTimers();
      try {
        let result: unknown;
        void checkOwnership(W, "t.example.com", { resolver: () => never, keys: [KEY] }).then(r => (result = r));
        await vi.advanceTimersByTimeAsync(4_900);
        expect(result).toBeUndefined();
        await vi.advanceTimersByTimeAsync(200);
        expect(result).toEqual({ verified: false, error: "the DNS lookup timed out" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves no timer behind when the lookups answer in time", async () => {
      vi.useFakeTimers();
      try {
        const { resolver } = dnsOf({ "_jitsu-challenge.t.example.com": [[own("t.example.com")]] });
        await checkOwnership(W, "t.example.com", { resolver, keys: [KEY] });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("prefers the nearest name even when the parent answers first", async () => {
      const resolver: TxtResolver = async host =>
        host === "_jitsu-challenge.t.example.com" ? slow(30, [[own("t.example.com")]]) : [[own("example.com")]];
      expect(await checkOwnership(W, "t.example.com", { resolver, keys: [KEY], deadlineMs: 2000 })).toMatchObject({
        verified: true,
        via: "t.example.com",
      });
    });
  });

  it("without a key it verifies nothing and says why, and never looks anything up", async () => {
    const { resolver, lookups } = dnsOf({ "_jitsu-challenge.t.example.com": [[own("t.example.com")]] });
    expect(await checkOwnership(W, "t.example.com", { resolver, keys: [] })).toEqual({
      verified: false,
      error: "no verification key is configured",
    });
    expect(lookups).toEqual([]);
  });

  it("does nothing for a wildcard", async () => {
    const { resolver, lookups } = dnsOf({});
    expect(await checkOwnership(W, "*.example.com", { resolver, keys: [KEY] })).toEqual({ verified: false });
    expect(lookups).toEqual([]);
  });
});

describe("challengeRecords", () => {
  it("lists one record per candidate name, computed with the first key", () => {
    const records = challengeRecords(W, "a.example.com", ["k1", "k2"]);
    expect(records.map(r => r.scope)).toEqual(["a.example.com", "example.com"]);
    expect(records[0]).toEqual({
      scope: "a.example.com",
      host: "_jitsu-challenge.a.example.com",
      value: challengeValue("k1", W, "a.example.com"),
    });
    expect(records[1].value).toBe(challengeValue("k1", W, "example.com"));
  });

  it("is empty without a key", () => {
    expect(challengeRecords(W, "a.example.com", [])).toEqual([]);
  });
});

describe("allowVerifyAttempt with an address", () => {
  it("limits one address to 60 a minute across workspaces, spends nothing on a refused call, and forgets after a minute", () => {
    const t0 = 1_000_000;
    const ip = "203.0.113.9";
    for (let i = 0; i < 60; i++) {
      expect(allowVerifyAttempt(`ws-${i % 5}-${t0}`, t0, ip)).toBe(true);
    }
    expect(allowVerifyAttempt(`ws-fresh-${t0}`, t0, ip)).toBe(false);
    // the refused call did not use up the workspace's own allowance
    expect(allowVerifyAttempt(`ws-fresh-${t0}`, t0, "203.0.113.10")).toBe(true);
    expect(allowVerifyAttempt(`ws-fresh-${t0}`, t0 + 61_000, ip)).toBe(true);
  });

  it("still limits a workspace to 20 a minute when the address is different every time, or unknown", () => {
    const t0 = 2_000_000;
    const w = `ws-single-${t0}`;
    const results = Array.from({ length: 22 }, (_, i) => allowVerifyAttempt(w, t0, i % 2 ? null : `198.51.100.${i}`));
    expect(results.filter(Boolean)).toHaveLength(20);
  });
});

describe("settings", () => {
  it("is off by default and for any unknown value", () => {
    expect(verificationMode()).toBe("off");
    expect(verificationActive()).toBe(false);
    vi.stubEnv("DOMAIN_VERIFICATION", "banana");
    expect(verificationMode()).toBe("off");
  });

  it("observe is on and withholds nothing", () => {
    vi.stubEnv("DOMAIN_VERIFICATION", " Observe ");
    expect(verificationMode()).toBe("observe");
    expect(verificationActive()).toBe(true);
    expect(verificationEnforced()).toBe(false);
  });

  // The test above used to say that enforce behaves as observe: phase 2 implements it.
  it("enforce is on and enforced, but only with a key to issue the values", () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", "k1");
    expect(verificationMode()).toBe("enforce");
    expect(verificationActive()).toBe(true);
    expect(verificationEnforced()).toBe(true);
  });

  // Without a key nobody can prove a name. Withholding everything unverified at that point would also stop every new customer, and a thrown
  // error in the export would stop ingest from getting its configuration, so the mode degrades to observe and says so.
  it("enforce without a key degrades to observe", () => {
    vi.stubEnv("DOMAIN_VERIFICATION", "enforce");
    expect(verificationMode()).toBe("observe");
    expect(verificationEnforced()).toBe(false);
    expect(verificationActive()).toBe(true);
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", " , ");
    expect(verificationMode()).toBe("observe");
  });

  it("reads the keys as a trimmed list without empty entries", () => {
    expect(verificationKeys()).toEqual([]);
    vi.stubEnv("DOMAIN_VERIFICATION_KEYS", " a , ,b,");
    expect(verificationKeys()).toEqual(["a", "b"]);
  });
});

describe("allowVerifyAttempt", () => {
  it("allows 20 attempts a minute per workspace, then refuses, and recovers", () => {
    const ws = `limit-${Math.random()}`;
    for (let i = 0; i < 20; i++) expect(allowVerifyAttempt(ws, 1_000 + i)).toBe(true);
    expect(allowVerifyAttempt(ws, 1_030)).toBe(false);
    expect(allowVerifyAttempt(`other-${ws}`, 1_030)).toBe(true);
    expect(allowVerifyAttempt(ws, 1_000 + 60_001)).toBe(true);
  });
});

describe("names whose challenge host would be too long", () => {
  // _jitsu-challenge. adds 17 characters, and a DNS name is at most 253. A valid hostname of 237 to 253 characters can be claimed,
  // but no record can be published at its own challenge host: it must not be offered, and its ancestors still can be.
  const long = (n: number) => {
    const label = "a".repeat(60);
    const parts: string[] = [];
    let name = "";
    while (name.length < n) {
      parts.push(label);
      name = parts.join(".") + ".example.com";
    }
    return name.slice(name.length - n).replace(/^\./, "x.");
  };

  it("never offers a record whose host is longer than 253 characters", () => {
    for (const length of [236, 237, 245, 253]) {
      const name = long(length);
      expect(name.length).toBe(length);
      for (const candidate of candidateNames(name)) {
        expect(challengeHost(candidate).length, `${length}: ${candidate.length}`).toBeLessThanOrEqual(253);
      }
      for (const record of challengeRecords("ws", name, ["k"])) {
        expect(record.host.length).toBeLessThanOrEqual(253);
      }
    }
  });

  it("still offers the ancestors that fit, and the name itself while it fits", () => {
    const fits = long(236);
    expect(candidateNames(fits)[0]).toBe(fits);
    const tooLong = long(240);
    const candidates = candidateNames(tooLong);
    expect(candidates).not.toContain(tooLong);
    expect(candidates.length).toBeGreaterThan(0);
  });
});

// The counters are kept per workspace and per address. A key was pruned only when it was used again and never deleted, so a console that stays up keeps one entry
// for every address that ever reached the limiter (review of 15 Dec 2026).
describe("allowVerifyAttempt memory", () => {
  it("drops the keys whose window has passed, so that memory follows the active traffic", () => {
    const t0 = 50_000_000;
    for (let i = 0; i < 300; i++) allowVerifyAttempt(`mem-ws-${i}`, t0, `198.51.100.${i % 250}`);
    expect(verifyLimiterKeyCount()).toBeGreaterThanOrEqual(300);
    // a minute and a bit later one caller arrives: everything that is older than the window is gone
    expect(allowVerifyAttempt("mem-fresh", t0 + 61_000, "203.0.113.99")).toBe(true);
    expect(verifyLimiterKeyCount()).toBeLessThanOrEqual(3);
  });

  // The sweep runs once a window. A sweep that removed every key would reset the quotas that are still in force: the quota below is filled between two sweeps and has
  // to still be full when the second one has run (review of 16 Dec 2026).
  it("keeps a full quota through the sweep that runs while the quota is still inside its window", () => {
    const t0 = 130_000_000;
    allowVerifyAttempt("sweep-clock-ws", t0); // starts the clock of the sweep: the next one is due at t0 + 60 000
    for (let i = 0; i < 20; i++) expect(allowVerifyAttempt("full-quota-ws", t0 + 30_000)).toBe(true);
    expect(allowVerifyAttempt("full-quota-ws", t0 + 30_000)).toBe(false); // full
    // the sweep is due now; the attempts of the quota are 30 seconds old, so it is still full
    expect(allowVerifyAttempt("full-quota-ws", t0 + 60_000)).toBe(false);
    // and it is open again once its own window has passed
    expect(allowVerifyAttempt("full-quota-ws", t0 + 30_000 + 60_001)).toBe(true);
  });

  it("keeps the keys that are still inside their window (control)", () => {
    const t0 = 90_000_000;
    allowVerifyAttempt("keep-ws", t0, "192.0.2.1");
    allowVerifyAttempt("other-ws", t0 + 30_000, "192.0.2.2");
    expect(allowVerifyAttempt("keep-ws", t0 + 30_000, "192.0.2.1")).toBe(true);
    for (let i = 0; i < 18; i++) allowVerifyAttempt("keep-ws", t0 + 30_000, "192.0.2.1");
    expect(allowVerifyAttempt("keep-ws", t0 + 30_000, "192.0.2.1")).toBe(false); // still counted: 20 in the window
  });
});
