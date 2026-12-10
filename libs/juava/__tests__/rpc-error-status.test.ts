import { afterEach, expect, test, vi } from "vitest";
import { ApiResponseError, rpc } from "../src";

// rpc keeps whatever fetch it was given; put the global one back so other files are unaffected.
afterEach(() => {
  rpc.useFetch(undefined as any);
  vi.restoreAllMocks();
});

function answer(status: number, body: unknown) {
  rpc.useFetch(
    (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch
  );
}

test.each([
  [404, { message: "object not found" }],
  [503, { error: "unavailable" }],
  [500, "plain text"],
])("a %i response becomes an ApiResponseError that carries the status", async (status, body) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  answer(status, body);
  const error = await rpc("https://registry.example.test/v2/x").catch(e => e);
  expect(error).toBeInstanceOf(ApiResponseError);
  expect(error.status).toBe(status);
});

test("the message and response are unchanged by the status", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  answer(404, { message: "object not found" });
  const error = await rpc("https://registry.example.test/v2/x").catch(e => e);
  expect(error.message).toBe("object not found");
  expect(error.response).toEqual({ message: "object not found" });
});

test("an error built without a status (the other call sites) has none", () => {
  expect(new ApiResponseError("m", {}, {}).status).toBeUndefined();
});
