import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { signFunctionsRequest } from "juava/src/functions-auth";
import { runFunctionChain } from "../src/lib/udf-chain";
import { storeErr } from "../src/lib/store";
import { callFunctionsServer } from "../src/lib/functions-server-client";
import { resetServerEnvCache } from "../src/serverEnv";
import { startTestFunctionsServer, writeTestConfigs, type TestFunctionsServer } from "./functions-server-helper";

// What a customer must never get back from a function error: the server's file paths, and text that our own
// services (the functions server, a proxy in front of it, the store) answered with.
const SERVER_PATH = /file:\/\/|workspace-worker|functions-server\.mjs|ext:deno|\/dist\/|jitsu-udf|__tests__/;
const HOST_MARKER = "HOST_MARKER_448";

describe("execution chain", () => {
  test("the exec log keeps the error's name and message, and no server frames", async () => {
    const { execLog } = await runFunctionChain(
      [
        {
          id: "udf.f1",
          exec: async () => {
            throw new Error("CHAIN_MARKER");
          },
        },
      ],
      { type: "track", messageId: "m1" } as any,
      { retries: 0 } as any,
      () => ({} as any)
    );
    const error = execLog[0].error as any;
    expect(error.message).toBe("CHAIN_MARKER");
    // The function above is a file in this repository, not customer code, so none of its frames is kept.
    expect(error.stack).toBe("Error: CHAIN_MARKER");
  });

  test.each([
    ["a string", "STRING_MARKER", "STRING_MARKER"],
    ["null", null, "null"],
    ["a plain object", { code: 7 }, "[object Object]"],
  ])("a thrown %s still gives a string name and message", async (_, thrown, expectedMessage) => {
    const { execLog } = await runFunctionChain(
      [
        {
          id: "udf.f1",
          // A retry policy used to be written onto the thrown value, which fails for a string or null.
          config: { retryPolicy: { retries: 1 } },
          exec: async () => {
            throw thrown;
          },
        } as any,
      ],
      { type: "track", messageId: "m1" } as any,
      { retries: 0 } as any,
      () => ({} as any)
    );
    // Over the wire, as the console receives it: its preview schema needs a string name and message.
    const error = JSON.parse(JSON.stringify(execLog[0].error));
    expect(error).toEqual({
      name: "Error",
      message: expectedMessage,
      // A thrown value that is not an Error has no stack; the console schema makes it optional.
      retryPolicy: { retries: 1 },
      functionId: "f1",
    });
  });
});

describe("our own services' error text", () => {
  test("a store error names the operation, not the driver's message", () => {
    const err = storeErr(
      "ns",
      "get",
      new Error(`${HOST_MARKER} connect ECONNREFUSED 10.0.0.5:27017`),
      "Error getting key k"
    );
    expect(err.message).toBe("Error getting key k: store error.");
  });

  describe("calling the functions server", () => {
    let stub: http.Server;
    let requests = 0;
    const priorTemplate = process.env.FUNCTIONS_SERVER_URL_TEMPLATE;
    const priorKey = process.env.FUNCTIONS_SERVER_PRIVATE_KEY;
    const chainCtx = { log: { info() {}, warn() {}, error() {}, debug() {} } } as any;

    beforeAll(async () => {
      process.env.FUNCTIONS_SERVER_PRIVATE_KEY = generateKeyPairSync("ed25519")
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      stub = http.createServer((req, res) => {
        requests++;
        res.writeHead(502, { "content-type": "text/html" });
        res.end(`<html>${HOST_MARKER} upstream fs-premium.internal:3401 bad gateway</html>`);
      });
      await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
    });

    afterAll(async () => {
      await new Promise(resolve => stub.close(resolve));
      for (const [key, value] of [
        ["FUNCTIONS_SERVER_URL_TEMPLATE", priorTemplate],
        ["FUNCTIONS_SERVER_PRIVATE_KEY", priorKey],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetServerEnvCache();
    });

    const call = () =>
      callFunctionsServer("dep", "conn1", { type: "track" } as any, {} as any, chainCtx, {} as any, {} as any).then(
        () => undefined,
        (e: any) => e
      );

    test("a non-200 answer gives its status, not its body", async () => {
      process.env.FUNCTIONS_SERVER_URL_TEMPLATE = `http://127.0.0.1:${(stub.address() as any).port}`;
      resetServerEnvCache();
      const before = requests;
      const err = await call();
      expect(requests).toBe(before + 1);
      expect(err.message).toBe("Functions processing failed: Functions server returned 502");
    });

    test("a connection error gives its code, not the host", async () => {
      // A port nothing listens on: the connection is refused.
      const closed = http.createServer();
      await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
      const port = (closed.address() as any).port;
      await new Promise(resolve => closed.close(resolve));
      process.env.FUNCTIONS_SERVER_URL_TEMPLATE = `http://127.0.0.1:${port}`;
      resetServerEnvCache();
      const err = await call();
      expect(err.message).toBe("Functions processing failed: ECONNREFUSED");
      expect(err.message).not.toContain(String(port));
    });
  });
});

describe("function preview on a real functions server", () => {
  let server: TestFunctionsServer | undefined;
  let directory: string;
  const priorKey = process.env.FUNCTIONS_SERVER_PRIVATE_KEY;

  beforeAll(async () => {
    vi.stubEnv("MONGODB_URL", "");
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("FUNCTIONS_CLASS", "test");
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "functions-error-safety-"));
    await writeTestConfigs(directory, {}, {});
    server = await startTestFunctionsServer(directory, 3499);
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    if (priorKey === undefined) delete process.env.FUNCTIONS_SERVER_PRIVATE_KEY;
    else process.env.FUNCTIONS_SERVER_PRIVATE_KEY = priorKey;
    vi.unstubAllEnvs();
  });

  async function preview(code: string) {
    const url = server!.baseUrl + "/udfrun";
    const body = JSON.stringify({
      functionId: "fn1",
      functionName: "probe",
      code,
      event: { type: "track", event: "x", messageId: "m1" },
      variables: {},
      store: {},
      workspaceId: "ws1",
    });
    const started = Date.now();
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signFunctionsRequest(process.env.FUNCTIONS_SERVER_PRIVATE_KEY, "test", url, body),
      },
      body,
    });
    expect(response.status).toBe(200);
    return { result: await response.json(), ms: Date.now() - started };
  }

  test("a thrown error keeps the customer's line and no server path", async () => {
    const { result } = await preview(
      `export default async function(event, ctx) {\n  throw new Error("THROW_MARKER");\n}`
    );
    expect(result.error.message).toBe("THROW_MARKER");
    expect(result.error.stack).toMatch(/^Error: THROW_MARKER\n    at .*<anonymous>:\d+:\d+/);
    expect(JSON.stringify(result.error)).not.toMatch(SERVER_PATH);
  });

  test("a thrown string gives a string name and message", async () => {
    const { result } = await preview(`export default async function(event, ctx) {\n  throw "STRING_MARKER";\n}`);
    expect(result.error.name).toBe("Error");
    expect(result.error.message).toBe("STRING_MARKER");
  });

  async function profilePreview(code: string) {
    const url = server!.baseUrl + "/profileudfrun";
    const body = JSON.stringify({
      id: "pb1",
      name: "probe",
      version: 1,
      code,
      workspaceId: "ws1",
      events: [{ type: "track", event: "x", messageId: "m1", userId: "u1" }],
      settings: { variables: {}, tableName: "profiles", destinationId: "d1" },
    });
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signFunctionsRequest(process.env.FUNCTIONS_SERVER_PRIVATE_KEY, "test", url, body),
      },
      body,
    });
    expect(response.status).toBe(200);
    return (await response.json()) as any;
  }

  test.each([
    ["the function body", `export default async function(events, user, ctx) {\n  throw "STRING_MARKER";\n}`, "Error"],
    [
      "the module's top level",
      `throw "STRING_MARKER";\nexport default async function(events, user, ctx) {}`,
      "CompilationError",
    ],
  ])("a profile function that throws a string in %s gives a string name and message", async (_, code, name) => {
    const result = await profilePreview(code);
    expect(result.error.name).toBe(name);
    expect(result.error.message).toBe("STRING_MARKER");
  });

  test("a function that formats stacks itself does not get server paths back", async () => {
    const { result } = await preview(`export default async function(event, ctx) {
  Error.prepareStackTrace = (e, frames) => String(e) + "\\n" + frames.map(f => "  in " + f.getFileName()).join("\\n");
  throw new Error("PREPARE_MARKER");
}`);
    expect(result.error.stack).toBe("Error: PREPARE_MARKER");
  });

  test("a crafted stack does not slow the preview down", async () => {
    const { result, ms } = await preview(`export default async function(event, ctx) {
  const e = new Error("x");
  e.name = "RetryError";
  e.stack = "RetryError: x\\n    at " + "a (eval at ,".repeat(17000) + " (<anonymous>:1:1)";
  throw e;
}`);
    expect(result.error.name).toBe("RetryError");
    expect(result.error.stack.length).toBeLessThan(1000);
    expect(ms).toBeLessThan(1500);
  });
});
