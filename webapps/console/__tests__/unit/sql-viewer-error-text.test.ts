import { describe, expect, it } from "vitest";
import { ApiResponseError } from "juava";
import { queryErrorText } from "../../components/SQLViewer/error-text";

// JITSU-321: a production 500 answers { error: "internal_error", message: "...Reference: <id>", requestId }. The viewer showed
// `error` alone, so a user saw "internal_error" and had no reference to quote.
describe("the text the SQL viewer shows for a failed query", () => {
  it("shows the reference of a production 500", () => {
    const e = new ApiResponseError(
      "500",
      { error: "internal_error", message: "Internal server error. Reference: req-7f3a", requestId: "req-7f3a" },
      {}
    );
    expect(queryErrorText(e)).toBe("Internal server error. Reference: req-7f3a");
  });

  it("shows the message of a refusal that has one", () => {
    expect(queryErrorText(new ApiResponseError("400", { message: "Invalid query: query: is required" }, {}))).toBe(
      "Invalid query: query: is required"
    );
  });

  it("falls back to `error` when the answer has no message, as before", () => {
    expect(queryErrorText(new ApiResponseError("500", { error: "table not found" }, {}))).toBe("table not found");
  });

  it("falls back to the error itself for a plain-text failure and for a plain error", () => {
    expect(queryErrorText(new ApiResponseError("Bad gateway", undefined as any, {}))).toContain("Bad gateway");
    expect(queryErrorText(new Error("Failed to fetch"))).toBe("Error: Failed to fetch");
    expect(queryErrorText("plain text")).toBe("plain text");
  });
});
