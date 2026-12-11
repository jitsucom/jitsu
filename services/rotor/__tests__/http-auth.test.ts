import { describe, expect, it, vi } from "vitest";
import { createHash } from "juava";

// Counts the credential checks that are made, to see that a request is not checked twice against the same entry.
const counted = vi.hoisted(() => ({ hash: 0, raw: 0 }));
vi.mock("juava", async importOriginal => {
  const original = await importOriginal<typeof import("juava")>();
  return {
    ...original,
    checkHash: (hash: string, secret: string) => {
      counted.hash++;
      return original.checkHash(hash, secret);
    },
    checkRawToken: (plain: string, secret: string) => {
      counted.raw++;
      return original.checkRawToken(plain, secret);
    },
  };
});
import { checkHttpAuth } from "../src/lib/http-auth";

const raw = (list: string) => (token: string) => checkHttpAuth(token, { ROTOR_RAW_AUTH_TOKENS: list });

describe("a list of raw tokens", () => {
  it("accepts each token in it and nothing else", () => {
    const check = raw("token-a,token-b");
    expect(check("token-a")).toBe(true);
    expect(check("token-b")).toBe(true);
    expect(check("token-c")).toBe(false);
    expect(check("token-")).toBe(false);
    expect(check("token-a,token-b")).toBe(false);
  });

  // The console sends the same configured value after "Bearer ", untrimmed, and rotor used to compare it with the entry as it is
  // written. A value that starts or ends with a space still has to work.
  it("keeps accepting a token that has a space at its start or end, as it is written in the list", () => {
    expect(raw(" token-a")(" token-a")).toBe(true);
    expect(raw("token-a ")("token-a ")).toBe(true);
    expect(raw("token-a, token-b")(" token-b")).toBe(true);
    expect(raw(" token-a")("token-b")).toBe(false);
  });

  it("does not accept a request without a token, whatever the list holds", () => {
    expect(raw("token-a")("")).toBe(false);
    expect(raw("token-a,token-b")("")).toBe(false);
  });

  // An empty entry (a trailing comma, two commas in a row) is a typo in the variable and not a token. Comparing it with the
  // empty token of a request that has no Authorization header used to be a match.
  it("does not turn a trailing comma into a token that matches a request without one", () => {
    expect(raw("token-a,")("")).toBe(false);
    expect(raw("token-a,")("token-a")).toBe(true);
  });

  it("does not turn two commas in a row, or a leading comma, into one either", () => {
    expect(raw("token-a,,token-b")("")).toBe(false);
    expect(raw("token-a,,token-b")("token-b")).toBe(true);
    expect(raw(",token-a")("")).toBe(false);
    expect(raw(",token-a")("token-a")).toBe(true);
  });

  it("does not turn a blank entry into one", () => {
    expect(raw("token-a, ")("")).toBe(false);
    expect(raw("token-a, ,token-b")("")).toBe(false);
  });

  it("authorizes nobody when the list has no token in it, instead of everybody", () => {
    for (const list of [",", ",,", " , "]) {
      const check = raw(list);
      expect(check(""), JSON.stringify(list)).toBe(false);
      expect(check("anything"), JSON.stringify(list)).toBe(false);
    }
  });

  it("ignores spaces around an entry, as the other services do", () => {
    const check = raw("token-a , token-b");
    expect(check("token-a")).toBe(true);
    expect(check("token-b")).toBe(true);
  });
});

describe("a list of hashed tokens", () => {
  const hashed = createHash("a-secret-token");

  it("accepts the secret of a hash in it, and not another one", () => {
    const check = (token: string) => checkHttpAuth(token, { ROTOR_AUTH_TOKENS: hashed });
    expect(check("a-secret-token")).toBe(true);
    expect(check("another-token")).toBe(false);
    expect(check("")).toBe(false);
  });

  it("does not accept a request without a token when the list ends with a comma", () => {
    const check = (token: string) => checkHttpAuth(token, { ROTOR_AUTH_TOKENS: `${hashed},` });
    expect(check("")).toBe(false);
    expect(check("a-secret-token")).toBe(true);
  });

  it("takes the hashed list when both are set, so a raw token is not accepted", () => {
    const check = (token: string) =>
      checkHttpAuth(token, { ROTOR_AUTH_TOKENS: hashed, ROTOR_RAW_AUTH_TOKENS: "raw-token" });
    expect(check("a-secret-token")).toBe(true);
    expect(check("raw-token")).toBe(false);
  });
});

describe("no token configured", () => {
  // Existing behavior, kept as it is: rotor starts open and logs a warning (the no-token mode is a separate item of JITSU-302).
  it("leaves rotor open", () => {
    expect(checkHttpAuth("", {})).toBe(true);
    expect(checkHttpAuth("anything", {})).toBe(true);
  });
});

describe("the number of credential checks", () => {
  it("is one per entry for an entry with no space around it, accepted or refused", () => {
    const hashed = [createHash("a-secret-token"), createHash("another-token")].join(",");
    counted.hash = 0;
    expect(checkHttpAuth("wrong-token", { ROTOR_AUTH_TOKENS: hashed })).toBe(false);
    expect(counted.hash).toBe(2);
    counted.hash = 0;
    expect(checkHttpAuth("another-token", { ROTOR_AUTH_TOKENS: hashed })).toBe(true);
    expect(counted.hash).toBe(2);
    counted.raw = 0;
    expect(checkHttpAuth("wrong", { ROTOR_RAW_AUTH_TOKENS: "token-a,token-b" })).toBe(false);
    expect(counted.raw).toBe(2);
  });

  it("is two for an entry with a space around it, one as written and one trimmed", () => {
    counted.raw = 0;
    expect(checkHttpAuth("wrong", { ROTOR_RAW_AUTH_TOKENS: " token-a" })).toBe(false);
    expect(counted.raw).toBe(2);
  });
});
