import { describe, expect, it } from "vitest";
import { ApiResponseError } from "juava";
import { withoutRequest } from "../../components/ObservabilityExportsEditor/error-details";

// JITSU-283: a rejected save answers 400 after the user typed a new header value, and the editor shows the failed request
// under "Show details".

const request = { method: "PUT", body: { headers: [{ name: "Authorization", value: "typed-secret-77" }] } };

describe("the error shown after a failed save", () => {
  it("does not hold the request, so the typed header value is not displayed", () => {
    const e = new ApiResponseError("The endpoint differs from the saved one.", { message: "x" }, request);
    const shown = withoutRequest(e);
    // `?? null`: an undefined request stringifies to undefined, which `toContain` rejects as an argument
    expect(JSON.stringify(shown.request ?? null)).not.toContain("typed-secret-77");
    expect(JSON.stringify({ ...shown })).not.toContain("typed-secret-77");
  });

  it("keeps the message and the response", () => {
    const e = new ApiResponseError("The endpoint differs from the saved one.", { message: "x" }, request);
    const shown = withoutRequest(e);
    expect(shown.message).toBe("The endpoint differs from the saved one.");
    expect(shown.response).toEqual({ message: "x" });
  });

  it("leaves the request undefined, so the error panel does not show an empty Request section", () => {
    const e = new ApiResponseError("The endpoint differs from the saved one.", { message: "x" }, request);
    const shown = withoutRequest(e);
    // an empty object is truthy, and the panel renders its Request section for any truthy value
    expect(shown.request).toBeUndefined();
    expect(Boolean(shown.request)).toBe(false);
  });

  // A save that fails the schema is answered with `{ message, zodError, body }`, where `body` is the request body as it was sent.
  it("does not hold the body the server sent back, and keeps the rest of the answer", () => {
    const answer = {
      message: "Can't parse request body for PUT /api/x",
      zodError: { issues: [{ code: "invalid_string", path: ["endpoint"] }] },
      body: { endpoint: "not a url", headers: [{ name: "Authorization", value: "typed-secret-77" }] },
    };
    const e = new ApiResponseError("Can't parse request body", answer, request);
    const shown = withoutRequest(e);
    expect(JSON.stringify({ ...shown })).not.toContain("typed-secret-77");
    expect(shown.response).toEqual({ message: answer.message, zodError: answer.zodError });
    // the error that was passed in is not changed
    expect(e.response).toHaveProperty("body");
  });

  // `rpc` leaves the response undefined for a plain-text error (a gateway 502): the error panel then shows no Response section,
  // and an empty object here would make it show one that holds only `{}`
  it("keeps an undefined response undefined, so the error panel shows no Response section", () => {
    const e = new ApiResponseError("boom", undefined as any, request);
    const shown = withoutRequest(e);
    expect(shown.response).toBeUndefined();
    expect(shown.request).toBeUndefined();
  });

  it("leaves any other error as it is", () => {
    const e = new Error("network down");
    expect(withoutRequest(e)).toBe(e);
  });
});
