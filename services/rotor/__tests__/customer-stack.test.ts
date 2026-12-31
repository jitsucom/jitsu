import { describe, expect, test } from "vitest";
import { customerStack } from "../src/lib/customer-stack";

// Frame shapes recorded from a real functions server (Deno 2.9.8), with the server's paths replaced.
const SERVER = "file:///app/services/rotor/dist/workspace-worker.mjs";
const SERVER_PATH = /file:\/\/|workspace-worker|functions-server\.mjs|ext:deno|\/app\/|\/tmp\/|jitsu-udf/;

// Worker runtime: the customer's code is evaluated, so its frames are `<anonymous>:line:column`.
const thrown = [
  "Error: THROW_MARKER from customer code",
  `    at Object.stdin_default [as exec] (eval at instantiateUdf (${SERVER}:620:19), <anonymous>:2:9)`,
  `    at helper (eval at instantiateUdf (${SERVER}:620:19), <anonymous>:7:3)`,
  "    at Array.map (<anonymous>)",
  `    at async runFunctionChain (${SERVER}:135765:18)`,
  `    at async self.onmessage (${SERVER}:766:18)`,
  "    at wrappedHandler (ext:deno_web/02_event.js:1606:12)",
].join("\n");

// In-process runtime: the customer's code is imported from a file under the temp directory.
const imported = [
  "TypeError: Cannot read properties of undefined (reading 'b')",
  "    at helper (file:///var/folders/xy/T/jitsu-udf/c_throw-f_throw.mjs:3:20)",
  "    at file:///var/folders/xy/T/jitsu-udf/c_throw-f_throw.mjs:7:27",
  "    at Object.stdin_default [as exec] (file:///var/folders/xy/T/jitsu-udf/c_throw-f_throw.mjs:12:15)",
  "    at async runFunctionChain (file:///app/services/rotor/dist/functions-server.mjs:135765:18)",
].join("\n");

const fetchFailed = ["Error: fetch failed", `    at self.onmessage (${SERVER}:766:18)`].join("\n");

describe("customerStack", () => {
  test("keeps the header and the customer's own frames, drops server frames and paths", () => {
    expect(customerStack(thrown, "Error", "THROW_MARKER from customer code")).toBe(
      [
        "Error: THROW_MARKER from customer code",
        "    at Object.stdin_default [as exec] (<anonymous>:2:9)",
        "    at helper (<anonymous>:7:3)",
      ].join("\n")
    );
  });

  test("keeps the customer's frames from the in-process runtime, without the temp file path", () => {
    expect(customerStack(imported, "TypeError", "Cannot read properties of undefined (reading 'b')")).toBe(
      [
        "TypeError: Cannot read properties of undefined (reading 'b')",
        "    at helper (<anonymous>:3:20)",
        "    at <anonymous>:7:27",
        "    at Object.stdin_default [as exec] (<anonymous>:12:15)",
      ].join("\n")
    );
  });

  test("an error raised in the server's code keeps only its header", () => {
    expect(customerStack(fetchFailed, "Error", "fetch failed")).toBe("Error: fetch failed");
  });

  test("a stack formatted by Error.prepareStackTrace is not trusted", () => {
    const formatted = `Error: x\n  in ${SERVER}:15\n  in ext:deno_web/02_event.js:1606`;
    expect(customerStack(formatted, "Error", "x")).toBe("Error: x");
  });

  test("the header comes from the name and message, not from the stack's first lines", () => {
    const replaced = `${SERVER} said no\n    at helper (eval at x (${SERVER}:1:1), <anonymous>:4:2)`;
    expect(customerStack(replaced, "Error", "boom")).toBe("Error: boom\n    at helper (<anonymous>:4:2)");
    expect(customerStack(replaced, undefined, undefined)).toBe("Error\n    at helper (<anonymous>:4:2)");
  });

  test("a frame name that is a path is dropped, the location is kept", () => {
    const s = `Error: x\n    at file:///etc/passwd (eval at y (${SERVER}:1:1), <anonymous>:5:1)`;
    expect(customerStack(s, "Error", "x")).toBe("Error: x\n    at <anonymous>:5:1");
  });

  test("a message line starting with 'at' stays in the header and is not repeated as a frame", () => {
    const message = "Upload failed\nat step 3 of 5\n    at fake (<anonymous>:1:1)";
    const s = `Error: ${message}\n    at real (eval at y (${SERVER}:1:1), <anonymous>:9:9)`;
    const out = customerStack(s, "Error", message);
    expect(out).toBe(`Error: ${message}\n    at real (<anonymous>:9:9)`);
    expect(customerStack(out, "Error", message)).toBe(out);
  });

  test("keeps the throw location when the message changed after the stack was read", () => {
    // V8 builds the stack on first read, so a function that reads it and then adds context to the message rethrows
    // an error whose stack header is shorter than its message. Evaluated like the worker evaluates customer code.
    const customerFn = new Function(
      "return function customerFn() { try { throw new Error('boom'); } catch (e) { void e.stack; e.message += '\\ncontext: step 2'; throw e; } }"
    )();
    let caught: any;
    try {
      customerFn();
    } catch (e) {
      caught = e;
    }
    const out = customerStack(caught.stack, caught.name, caught.message)!;
    expect(out).toMatch(/^Error: boom\ncontext: step 2\n    at customerFn \(<anonymous>:\d+:\d+\)/);
    expect(customerStack(out, caught.name, caught.message)).toBe(out);
  });

  test("a large multi-line message is not scanned past the stack limit", () => {
    const message = "x\n".repeat(1_000_000);
    const start = performance.now();
    const out = customerStack(`Error: ${message}    at f (<anonymous>:1:1)`, "Error", message)!;
    expect(performance.now() - start).toBeLessThan(50);
    expect(out.startsWith(`Error: ${message}`)).toBe(true);
  });

  test("no server path survives in any output", () => {
    for (const [s, name, message] of [
      [thrown, "Error", "THROW_MARKER from customer code"],
      [imported, "TypeError", "Cannot read properties of undefined (reading 'b')"],
      [fetchFailed, "Error", "fetch failed"],
    ]) {
      expect(customerStack(s, name, message)).not.toMatch(SERVER_PATH);
    }
  });

  test("applying it to its own output gives the same result", () => {
    for (const [s, name, message] of [
      [thrown, "Error", "THROW_MARKER from customer code"],
      [imported, "TypeError", "Cannot read properties of undefined (reading 'b')"],
    ]) {
      const once = customerStack(s, name, message);
      expect(customerStack(once, name, message)).toBe(once);
    }
  });

  test("keeps at most 20 frames", () => {
    const s = "Error: x\n" + Array.from({ length: 50 }, (_, i) => `    at f${i} (<anonymous>:${i}:1)`).join("\n");
    expect(customerStack(s, "Error", "x")!.split("\n")).toHaveLength(21);
  });

  test("a crafted stack costs no more than a normal one", () => {
    // Shapes that made the earlier regex take seconds: a long line that matches, and a long line that does not.
    const crafted = [
      "RetryError: x\n    at " + "a (eval at ,".repeat(17000) + " (<anonymous>:1:1)",
      "RetryError: x\n    at x" + " ".repeat(80_000) + "(q (<anonymous>:1:2)",
      "RetryError: x\n    at " + " ".repeat(10_000) + "y",
      "RetryError: x\n" + `    at ${"n".repeat(1000)} (<anonymous>:1:1)\n`.repeat(5000),
    ];
    for (const s of crafted) {
      const start = performance.now();
      const out = customerStack(s, "RetryError", "x")!;
      const second = customerStack(out, "RetryError", "x");
      expect(performance.now() - start).toBeLessThan(100);
      expect(second).toBe(out);
      expect(out.length).toBeLessThan(25_000);
    }
  });

  test("no stack gives undefined", () => {
    expect(customerStack(undefined)).toBeUndefined();
    expect(customerStack("")).toBeUndefined();
    expect(customerStack(42)).toBeUndefined();
  });
});
