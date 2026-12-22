import { describe, expect, it } from "vitest";
import { boundText, boundTaskText, MAX_CONNECTOR_TEXT_BYTES } from "../../lib/server/bounded-text";

const kept = (out: string) => out.split(" … [truncated ")[0];

describe("boundText", () => {
  it("passes short text and non-strings through", () => {
    expect(boundText("invalid credentials")).toBe("invalid credentials");
    expect(boundText(undefined)).toBeUndefined();
    expect(boundText(null)).toBeNull();
    expect(boundText("a".repeat(MAX_CONNECTOR_TEXT_BYTES))).toBe("a".repeat(MAX_CONNECTOR_TEXT_BYTES));
  });

  it("drops text past the cap, stays within the limit and counts what it dropped", () => {
    const s = "x".repeat(3000) + "MARKER";
    const out = boundText(s);
    expect(out).not.toContain("MARKER");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
    expect(out.endsWith(` … [truncated ${Buffer.byteLength(s) - Buffer.byteLength(kept(out))} bytes]`)).toBe(true);
  });

  it("is idempotent, so bounding on read keeps the count from the write", () => {
    const once = boundText("z".repeat(5_000_000) + "MARKER");
    expect(boundText(once)).toBe(once);
  });

  it("counts bytes, not characters, and never splits a character", () => {
    for (const ch of ["é", "😀", "漢"]) {
      const out = boundText(ch.repeat(2000));
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
      expect(kept(out)).toBe(ch.repeat(kept(out).length / ch.length));
    }
  });

  it("stays within very small limits, idempotent, without splitting a character", () => {
    for (const s of ["q".repeat(100), "é".repeat(100), "😀".repeat(100)]) {
      for (let limit = 0; limit <= 40; limit++) {
        const out = boundText(s, limit);
        expect(Buffer.byteLength(out)).toBeLessThanOrEqual(limit);
        expect(out).not.toMatch(/[\uD800-\uDBFF]$/);
        expect(boundText(out, limit)).toBe(out);
      }
    }
  });

  it("stays cheap on a very large input", () => {
    const start = Date.now();
    expect(Buffer.byteLength(boundText("y".repeat(30 * 1024 * 1024)))).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe("boundTaskText", () => {
  it("keeps the per-stream statistics JSON valid and bounds only each stream's error", () => {
    const stats: Record<string, any> = {};
    for (let i = 0; i < 100; i++) stats[`stream_${i}`] = { events: i, bytes: i * 10, status: "SUCCESS" };
    stats.stream_7 = { events: 0, bytes: 0, status: "FAILED", error: "e".repeat(3_000_000) + "MARKER" };
    const description = JSON.stringify(stats);
    expect(description.length).toBeGreaterThan(MAX_CONNECTOR_TEXT_BYTES);
    const out = boundTaskText({ task_id: "t", error: "x".repeat(5000), description });
    const parsed = JSON.parse(out.description!);
    expect(Object.keys(parsed)).toHaveLength(100);
    expect(parsed.stream_42).toEqual({ events: 42, bytes: 420, status: "SUCCESS" });
    expect(parsed.stream_7.error).not.toContain("MARKER");
    expect(Buffer.byteLength(parsed.stream_7.error)).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
    expect(Buffer.byteLength(out.error!)).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
  });

  it("leaves a large statistics JSON without long errors byte-for-byte unchanged", () => {
    const stats: Record<string, any> = {};
    for (let i = 0; i < 200; i++) stats[`stream_${i}`] = { events: i, bytes: i, status: "SUCCESS" };
    const description = JSON.stringify(stats);
    expect(boundTaskText({ description }).description).toBe(description);
  });

  it("bounds a description that is not JSON as text", () => {
    const out = boundTaskText({ description: "raw " + "r".repeat(10_000) + "MARKER" });
    expect(out.description).not.toContain("MARKER");
    expect(Buffer.byteLength(out.description!)).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
  });
});
