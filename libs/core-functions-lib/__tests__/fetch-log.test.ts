import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fetchBodySize,
  fetchErrorCategory,
  fetchLogHost,
  sanitizeHttpRequestLog,
} from "../src/functions/lib/fetch-log";

// JITSU-416: a function's outgoing HTTP call leaves only host, method, status, sizes, elapsed time and an error
// category in the logs. A marker secret is put everywhere a destination credential can sit; it must reach no log.

const MARKER = "s3cr3t-JITSU416-marker";

let server: http.Server;
let port: number;
const received: { url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      received.push({ url: req.url, headers: req.headers, body });
      if (req.url?.startsWith("/slow")) {
        setTimeout(() => res.end("late"), 500);
        return;
      }
      res.statusCode = 400;
      res.statusMessage = `Bad ${MARKER}`;
      res.setHeader("x-echo", MARKER);
      res.end(JSON.stringify({ error: `invalid key ${MARKER}` }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise(resolve => server.close(resolve)));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Stored = { level: string; message: any };

// The module is loaded fresh with the guard off (the server is on loopback) and juava at debug, so the debug lines
// printed to the pod log are captured as well. console.log is spied before juava loads: juava keeps a reference to it.
async function loadFetch(logLevel: "info" | "debug" = "info", fetchTimeoutMs = 2000) {
  vi.resetModules();
  vi.stubEnv("FETCH_FORBID_LOCAL", "");
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: any[]) => {
    printed.push(args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  });
  const juava = await import("juava");
  juava.setGlobalLogLevel("debug");
  const { makeFetch } = await import("../src/functions/lib/index");
  const stored: Stored[] = [];
  const store = {
    log: (_con: string, level: string, message: any) => stored.push({ level, message }),
    close() {},
    deadLetter() {},
  };
  const fetch = makeFetch("con", store as any, logLevel, fetchTimeoutMs, "ws");
  return { fetch, stored, printed };
}

const secretRequest = () => ({
  url: `http://127.0.0.1:${port}/hook/${MARKER}?api_key=${MARKER}#${MARKER}`,
  init: {
    method: "POST",
    headers: {
      Authorization: `Bearer ${MARKER}`,
      "X-Api-Key": MARKER,
      Cookie: `sid=${MARKER}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ password: MARKER }),
  },
});

const ctx = {
  function: { id: "fn1", type: "udf" },
  props: {},
};
const event = { messageId: "m1", properties: { email: MARKER } } as any;

describe("makeFetch logs", () => {
  it("keep host, method, status and sizes, and no secret from the URL, headers, bodies or event", async () => {
    const { fetch, stored, printed } = await loadFetch();
    const { url, init } = secretRequest();
    const res = await fetch(url, init, { ctx, event });

    // the function itself still gets the full response
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(MARKER);
    expect(received.at(-1)?.headers["x-api-key"]).toBe(MARKER);

    expect(stored).toHaveLength(1);
    expect(stored[0].message).toEqual({
      type: "http-request",
      functionId: "fn1",
      functionType: "udf",
      host: `127.0.0.1:${port}`,
      method: "POST",
      status: 400,
      requestBytes: init.body.length,
      responseBytes: JSON.stringify({ error: `invalid key ${MARKER}` }).length,
      elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(stored)).not.toContain(MARKER);
    // the debug line printed for a status >= 300
    expect(printed.some(l => l.includes("[FETCH]") && l.includes(`127.0.0.1:${port}`))).toBe(true);
    expect(printed.join("\n")).not.toContain(MARKER);
  });

  it("log a failed call as a category, without the error text", async () => {
    const { fetch, stored, printed } = await loadFetch("info", 100);
    await expect(fetch(`http://127.0.0.1:${port}/slow/${MARKER}?token=${MARKER}`, undefined, { ctx })).rejects.toThrow(
      /timeout/
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].message).toMatchObject({ host: `127.0.0.1:${port}`, method: "GET", error: "timeout" });
    expect(stored[0].message).not.toHaveProperty("status");
    expect(JSON.stringify(stored)).not.toContain(MARKER);
    expect(printed.some(l => l.includes("[FETCH]") && l.includes("timeout"))).toBe(true);
    expect(printed.join("\n")).not.toContain(MARKER);
  });

  it("log a network error as a category; the error text quoting the URL goes only to the function", async () => {
    const { fetch, stored, printed } = await loadFetch();
    // nothing listens on port 1
    const err = await fetch(`http://127.0.0.1:1/x?key=${MARKER}`, { method: "PUT", body: MARKER }, { ctx }).catch(
      e => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(stored[0].message).toEqual({
      type: "http-request",
      functionId: "fn1",
      functionType: "udf",
      host: "127.0.0.1:1",
      method: "PUT",
      requestBytes: MARKER.length,
      error: "network",
      elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(stored)).not.toContain(MARKER);
    expect(printed.join("\n")).not.toContain(MARKER);
  });

  it("log a URL with credentials (which fetch refuses, quoting the URL) as a category only", async () => {
    const { fetch, stored, printed } = await loadFetch();
    const err = await fetch(`http://user:${MARKER}@127.0.0.1:${port}/x`, undefined, { ctx }).catch(e => e);
    expect(String(err?.message)).toContain(MARKER);
    expect(stored[0].message).toMatchObject({ host: `127.0.0.1:${port}`, error: expect.any(String) });
    expect(JSON.stringify(stored)).not.toContain(MARKER);
    expect(printed.join("\n")).not.toContain(MARKER);
  });

  it("log nothing outside debug mode when the level is debug", async () => {
    const { fetch, stored } = await loadFetch("debug");
    await fetch(`http://127.0.0.1:${port}/x`, undefined, { ctx });
    expect(stored).toEqual([]);
  });

  it("store a reduced entry when the level is debug and the function is in debug mode", async () => {
    const { fetch, stored, printed } = await loadFetch("debug");
    const { url, init } = secretRequest();
    const debugCtx = { ...ctx, function: { ...ctx.function, debugTill: new Date(Date.now() + 60_000) } };
    await fetch(url, init, { ctx: debugCtx, event });
    expect(stored).toEqual([
      {
        level: "debug",
        message: {
          type: "http-request",
          functionId: "fn1",
          functionType: "udf",
          host: `127.0.0.1:${port}`,
          method: "POST",
          status: 400,
          requestBytes: init.body.length,
          responseBytes: expect.any(Number),
          elapsedMs: expect.any(Number),
        },
      },
    ]);
    expect(JSON.stringify(stored)).not.toContain(MARKER);
    expect(printed.join("\n")).not.toContain(MARKER);
  });

  it("store nothing when the caller passes log: false; the debug line is still printed, reduced", async () => {
    const { fetch, stored, printed } = await loadFetch();
    const { url, init } = secretRequest();
    const res = await fetch(url, init, { ctx, event, log: false });
    expect(res.status).toBe(400);
    expect(stored).toEqual([]);
    expect(printed.some(l => l.includes("[FETCH]") && l.includes(`127.0.0.1:${port}`) && l.includes("400"))).toBe(true);
    expect(printed.join("\n")).not.toContain(MARKER);

    // a failed call: same, nothing stored
    await expect(fetch(`http://127.0.0.1:1/x?key=${MARKER}`, undefined, { ctx, log: false })).rejects.toThrow();
    expect(stored).toEqual([]);
    expect(printed.join("\n")).not.toContain(MARKER);
  });

  // loadFetch loads the modules fresh, so the spy goes on the fetch-log instance that this makeFetch uses
  async function loadFetchWithSizeSpy(logLevel: "info" | "debug") {
    const loaded = await loadFetch(logLevel);
    const sizeSpy = vi.spyOn(await import("../src/functions/lib/fetch-log"), "fetchBodySize");
    return { ...loaded, sizeSpy };
  }

  it("measure the request body only when an entry is logged", async () => {
    const url = `http://127.0.0.1:${port}/x`;
    const init = { method: "POST", body: "abc" };

    // level debug, function not in debug mode: nothing is logged, so nothing is measured
    const off = await loadFetchWithSizeSpy("debug");
    await off.fetch(url, init, { ctx });
    await off.fetch(`http://127.0.0.1:1/x`, init, { ctx }).catch(() => {});
    expect(off.stored).toEqual([]);
    expect(off.sizeSpy).not.toHaveBeenCalled();

    // logging on: measured once per call, and the size is in the entry
    const on = await loadFetchWithSizeSpy("info");
    await on.fetch(url, init, { ctx });
    expect(on.sizeSpy).toHaveBeenCalledTimes(1);
    expect(on.stored[0].message).toMatchObject({ status: 400, requestBytes: 3 });
    await on.fetch(`http://127.0.0.1:1/x`, init, { ctx }).catch(() => {});
    expect(on.sizeSpy).toHaveBeenCalledTimes(2);
    expect(on.stored[1].message).toMatchObject({ error: "network", requestBytes: 3 });

    // log: false still prints the debug line, which carries no size, but the entry is built as before
    const noStore = await loadFetchWithSizeSpy("info");
    await noStore.fetch(url, init, { ctx, log: false });
    expect(noStore.stored).toEqual([]);
  });
});

describe("sanitizeHttpRequestLog", () => {
  it("reduces an entry in the old shape (from a functions server on an older version)", () => {
    const old = {
      functionId: "fn1",
      functionType: "udf",
      type: "http-request",
      url: `https://user:${MARKER}@api.example.com:8443/v1/${MARKER}?k=${MARKER}`,
      method: "post",
      body: MARKER,
      headers: { "X-Api-Key": MARKER },
      event: { email: MARKER },
      status: 401,
      statusText: MARKER,
      response: { error: MARKER },
      elapsedMs: 12,
    };
    expect(sanitizeHttpRequestLog(old)).toEqual({
      type: "http-request",
      functionId: "fn1",
      functionType: "udf",
      host: "api.example.com:8443",
      method: "POST",
      status: 401,
      elapsedMs: 12,
    });
    // the old error was the error's text
    expect(sanitizeHttpRequestLog({ ...old, status: undefined, error: `connect to ${MARKER} failed` })).toMatchObject({
      error: "network",
    });
  });

  it("does not trust a host field or a method field that carries more than a host or a method", () => {
    const out = sanitizeHttpRequestLog({ host: `h.example.com/${MARKER}?q=${MARKER}`, method: `GET ${MARKER}` });
    expect(out).toEqual({ type: "http-request", host: "h.example.com", method: "GET" });
  });

  it("keeps an explicit port of the host field and an HTTP method with a hyphen", () => {
    expect(sanitizeHttpRequestLog({ host: "api.example.com:80", method: "post" })).toEqual({
      type: "http-request",
      host: "api.example.com:80",
      method: "POST",
    });
    expect(sanitizeHttpRequestLog({ host: "[::1]:8080", method: "M-SEARCH" })).toEqual({
      type: "http-request",
      host: "[::1]:8080",
      method: "M-SEARCH",
    });
    expect(sanitizeHttpRequestLog({ host: `user:${MARKER}@h.example.com:80` }).host).toBe("h.example.com");
  });

  it("replaces anything that is not a number in the numeric fields", () => {
    const out = sanitizeHttpRequestLog({ url: "https://a.example", status: MARKER, responseBytes: MARKER } as any);
    expect(JSON.stringify(out)).not.toContain(MARKER);
  });
});

describe("helpers", () => {
  it.each([
    [`https://u:${MARKER}@a.example.com/p?q=${MARKER}#${MARKER}`, "a.example.com"],
    ["http://[::1]:8080/x", "[::1]:8080"],
    ["not a url", "?"],
    [undefined, "?"],
  ])("fetchLogHost(%s) = %s", (url, host) => {
    expect(fetchLogHost(url)).toBe(host);
  });

  it.each([
    ["é", 2],
    [new Uint8Array(7), 7],
    [new URLSearchParams({ a: "1" }), 3],
    [undefined, undefined],
    [{ unknown: true }, undefined],
  ])("fetchBodySize(%o) = %s", (body, size) => {
    expect(fetchBodySize(body)).toBe(size);
  });

  it.each([
    [Object.assign(new Error("x"), { name: "TimeoutError" }), "timeout"],
    [new Error("Fetch request exceeded timeout 100ms and was aborted"), "timeout"],
    [Object.assign(new Error("fetch failed"), { code: "EBLOCKED" }), "blocked"],
    [Object.assign(new Error("fetch failed"), { cause: { code: "EBLOCKED" } }), "blocked"],
    // the message makeFetch really throws: it mentions "timeout" and must still not be read as one
    [
      Object.assign(new Error("Fetch request throttled because of timeout rate: 0.5"), { name: "ThrottleError" }),
      "throttled",
    ],
    [Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" }), "invalid-url"],
    [new Error(`ECONNREFUSED ${MARKER}`), "network"],
    [undefined, "network"],
  ])("fetchErrorCategory(%o) = %s", (err, category) => {
    expect(fetchErrorCategory(err)).toBe(category);
  });
});
