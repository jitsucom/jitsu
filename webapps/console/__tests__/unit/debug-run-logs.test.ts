import { describe, expect, it } from "vitest";
import { sanitizeRunLogs } from "../../lib/server/debug-service";

// JITSU-416: the function debugger returns the functions server's logs to the browser. A functions server on an
// older version still sends http-request entries with the URL, headers, bodies and response.

const MARKER = "s3cr3t-JITSU416-marker";

describe("sanitizeRunLogs", () => {
  it("reduces http-request entries and keeps other log entries as they are", () => {
    const plain = { level: "info", message: "ran", type: "log-info", timestamp: "2026-12-30T00:00:00Z" };
    const res = sanitizeRunLogs({
      result: "ok",
      store: { k: "v" },
      logs: [
        {
          level: "info",
          type: "http-request",
          timestamp: "2026-12-30T00:00:00Z",
          message: {
            type: "http-request",
            functionId: "fn1",
            url: `https://user:${MARKER}@api.example.com:8443/v1/${MARKER}?api_key=${MARKER}`,
            method: "POST",
            body: JSON.stringify({ password: MARKER }),
            headers: { "X-Api-Key": MARKER },
            status: 401,
            statusText: MARKER,
            response: { error: MARKER },
            error: `connect failed: https://user:${MARKER}@api.example.com`,
            elapsedMs: 7,
          },
        },
        plain,
      ],
    });
    expect(res.result).toBe("ok");
    expect(res.store).toEqual({ k: "v" });
    expect(res.logs[0]).toEqual({
      level: "info",
      type: "http-request",
      timestamp: "2026-12-30T00:00:00Z",
      message: {
        type: "http-request",
        functionId: "fn1",
        host: "api.example.com:8443",
        method: "POST",
        status: 401,
        elapsedMs: 7,
        error: "network",
      },
    });
    expect(res.logs[1]).toBe(plain);
    expect(JSON.stringify(res)).not.toContain(MARKER);
  });

  it("returns a result without logs unchanged", () => {
    const notReady = { error: { name: "FunctionRuntimeNotReady", message: "later" }, store: {} } as any;
    expect(sanitizeRunLogs(notReady)).toBe(notReady);
  });
});
