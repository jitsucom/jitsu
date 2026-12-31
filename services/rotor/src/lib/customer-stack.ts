// No imports: this module is bundled into the functions server, the function worker and the profile runtime.

// A function controls its error's stack, so every bound here keeps the work linear and small whatever it contains.
const maxStackLength = 16 * 1024;
const maxLineLength = 1024;
const maxFrames = 20;

// Matched only against a line already capped at maxLineLength. Each pattern is anchored at the end and has no nested or
// overlapping quantifiers, so a match attempt costs a bounded amount of work per start position.
// Code evaluated in a worker (`new Function`): "... <anonymous>:12:34)" at the end of the line.
const evaluatedLocation = /<anonymous>:(\d{1,7}):(\d{1,7})\)?$/;
// Code imported from a file by the in-process runtime: ".../jitsu-udf/<connection>-<function>.mjs:12:34)".
const importedLocation = /\/jitsu-udf\/[\w.-]{1,300}\.mjs:(\d{1,7}):(\d{1,7})\)?$/;
// A frame name worth keeping: an identifier path such as `helper`, `Object.stdin_default [as exec]`, `async run`.
const safeName = /^[\w$.\[\] <>-]{1,120}$/;

function customerFrame(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("at ")) {
    return undefined;
  }
  const location = evaluatedLocation.exec(trimmed) ?? importedLocation.exec(trimmed);
  if (!location) {
    return undefined;
  }
  const where = `<anonymous>:${location[1]}:${location[2]}`;
  const open = trimmed.indexOf(" (");
  const name = open > 3 ? trimmed.slice(3, open) : undefined;
  return name && safeName.test(name) ? `    at ${name} (${where})` : `    at ${where}`;
}

/**
 * The stack of a function error as a customer may see it: "Name: message", built from the error's own name and
 * message, then at most 20 frames in the customer's own code, as `at <name> (<anonymous>:line:column)`. Frames of the
 * server's own code, and the server's file paths in customer frames, are dropped. Nothing else from the stack is
 * kept, because a function can format its stack itself (`Error.prepareStackTrace`) or replace it outright.
 * Returns undefined when there is no stack. Applying it to its own output gives the same result.
 */
export function customerStack(stack: unknown, name?: unknown, message?: unknown): string | undefined {
  if (typeof stack !== "string" || stack.length === 0) {
    return undefined;
  }
  const errorName = typeof name === "string" && name.length > 0 ? name : "Error";
  const header = typeof message === "string" && message.length > 0 ? `${errorName}: ${message}` : errorName;
  const frames: string[] = [];
  const capped = stack.slice(0, maxStackLength);
  const lines = capped.split("\n");
  // Frames come after the stack's own "Name: message" lines. When the stack starts with the current header, skip
  // exactly its lines, so a message line that looks like a frame is never repeated as one. Otherwise the message
  // changed after the stack was captured (V8 builds it on first read): skip up to the stack's first frame instead.
  // `startsWith` reads no further than the capped stack, so a large message is never scanned past that limit.
  // A stack with no frame at all gives no frames either way: every line is still matched strictly below.
  const skip = capped.startsWith(header)
    ? header.split("\n").length
    : Math.max(
        0,
        lines.findIndex(line => line.trimStart().startsWith("at "))
      );
  for (const line of lines.slice(skip)) {
    if (frames.length >= maxFrames) {
      break;
    }
    if (line.length > maxLineLength) {
      continue;
    }
    const frame = customerFrame(line);
    if (frame) {
      frames.push(frame);
    }
  }
  return [header, ...frames].join("\n");
}
