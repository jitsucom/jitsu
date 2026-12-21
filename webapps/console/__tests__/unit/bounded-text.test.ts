import { describe, expect, it } from "vitest";
import { boundText, boundTaskText, MAX_CONNECTOR_TEXT_BYTES } from "../../lib/server/bounded-text";

describe("boundText", () => {
  it("passes short text and non-strings through", () => {
    expect(boundText("invalid credentials")).toBe("invalid credentials");
    expect(boundText(undefined)).toBeUndefined();
    expect(boundText(null)).toBeNull();
    expect(boundText("a".repeat(MAX_CONNECTOR_TEXT_BYTES))).toBe("a".repeat(MAX_CONNECTOR_TEXT_BYTES));
  });

  it("drops text past the cap and says how much", () => {
    const out = boundText("x".repeat(3000) + "MARKER");
    expect(out).not.toContain("MARKER");
    expect(out).toBe("x".repeat(MAX_CONNECTOR_TEXT_BYTES) + " … [truncated 958 bytes]");
  });

  it("counts bytes, not characters, and never splits a character", () => {
    for (const ch of ["é", "😀", "漢"]) {
      const out = boundText(ch.repeat(2000));
      const kept = out.split(" … [truncated")[0];
      expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(MAX_CONNECTOR_TEXT_BYTES);
      expect(kept).toBe(ch.repeat(kept.length / ch.length));
      expect(Buffer.from(kept, "utf8").toString("utf8")).toBe(kept);
    }
  });

  it("stays cheap on a very large input", () => {
    const s = "y".repeat(30 * 1024 * 1024);
    const start = Date.now();
    expect(Buffer.byteLength(boundText(s))).toBeLessThan(MAX_CONNECTOR_TEXT_BYTES + 64);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("bounds both free-text fields of a task", () => {
    const t = boundTaskText({ task_id: "t", error: "e".repeat(5000), description: "d".repeat(5000) });
    expect(t.task_id).toBe("t");
    expect(Buffer.byteLength(t.error!)).toBeLessThan(MAX_CONNECTOR_TEXT_BYTES + 64);
    expect(Buffer.byteLength(t.description!)).toBeLessThan(MAX_CONNECTOR_TEXT_BYTES + 64);
  });
});
