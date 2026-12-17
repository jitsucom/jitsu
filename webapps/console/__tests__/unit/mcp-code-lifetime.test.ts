import { describe, expect, it } from "vitest";
import { peekResult } from "../../lib/server/rate-limit/peek";
import { CODE_TTL_MS } from "../../lib/server/mcp-server/codes";

// JITSU-295: the token endpoint refuses an address that used its budget and says when to come back (Retry-After). A client that
// is refused on the exchange of an authorization code and obeys must still find the code valid, or the user has to authorize
// again: the code outlives the longest wait the limiter can advertise.
const W = 60_000;

function longestRetryAfterMs(): number {
  let longest = 0;
  for (const limit of [1, 5, 60, 120, 1000]) {
    for (const current of [limit, 2 * limit, 10 * limit]) {
      for (const previous of [0, limit, 2 * limit, 10 * limit]) {
        for (const offset of [0, 1_000, 10_000, 30_000, 59_000]) {
          const result = peekResult(
            { authClass: "ip", principal: "p", method: "POST", bucket: "token", limit, windowMs: W },
            current,
            previous,
            0,
            10 * W + offset
          );
          longest = Math.max(longest, result.retryAfterSec * 1000);
        }
      }
    }
  }
  return longest;
}

describe("the authorization code and the token endpoint's Retry-After", () => {
  it("the limiter advertises at most two windows", () => {
    expect(longestRetryAfterMs()).toBe(2 * W);
  });

  it("a fresh code outlives the longest advertised wait, with time left to retry", () => {
    // 30 s: the retry itself (the client wakes up, builds the request, sends it)
    expect(CODE_TTL_MS).toBeGreaterThan(longestRetryAfterMs() + 30_000);
  });
});
