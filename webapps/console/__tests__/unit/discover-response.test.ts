import { describe, expect, it } from "vitest";
import { classifyDiscoverResponse } from "../../lib/shared/discover-response";

// `sources/discover` answers the first request and every poll in the same shapes. A page that reads only the first answer
// for `noCatalog` treats a later poll that gets it as a failure (the catalog key changes when the credentials are updated).

describe("an answer of the discover route", () => {
  it("is a missing catalog when the server says so, with its message", () => {
    expect(classifyDiscoverResponse({ ok: false, noCatalog: true, error: "no catalog for you" })).toEqual({
      kind: "noCatalog",
      message: "no catalog for you",
    });
  });

  it("is a missing catalog with a default message when none is given", () => {
    expect(classifyDiscoverResponse({ ok: false, noCatalog: true })).toEqual({
      kind: "noCatalog",
      message: "The connector catalog has not been loaded yet.",
    });
  });

  it("is an error when it carries one, and not a missing catalog", () => {
    expect(classifyDiscoverResponse({ ok: false, error: "boom" })).toEqual({ kind: "error", error: "boom" });
  });

  it("is the catalog when it is ok", () => {
    const catalog = { streams: [] };
    expect(classifyDiscoverResponse({ ok: true, catalog })).toEqual({ kind: "catalog", catalog });
  });

  it("is pending while the job runs", () => {
    expect(classifyDiscoverResponse({ ok: false, pending: true })).toEqual({ kind: "pending" });
  });
});
