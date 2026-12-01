import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { enforcedPolicy, MONACO_VS_URL, strictPolicy } from "../../lib/shared/content-security-policy";

// JITSU-268: script-src without 'unsafe-inline', so injected markup cannot run script

const directives = (policy: string) =>
  Object.fromEntries(
    policy.split(";").map(d => {
      const [name, ...sources] = d.trim().split(/\s+/);
      return [name, sources];
    })
  );

describe("strictPolicy", () => {
  const d = directives(strictPolicy);

  it("lets no inline script or eval run, and no script from an arbitrary https host", () => {
    for (const name of ["script-src", "default-src"]) {
      expect(d[name]).not.toContain("'unsafe-inline'");
      expect(d[name]).not.toContain("'unsafe-eval'");
      expect(d[name]).not.toContain("https:");
      expect(d[name]).not.toContain("*");
    }
  });

  it("allows scripts only from the console itself and three named places", () => {
    expect(d["script-src"]).toEqual([
      "'self'",
      "https://apis.google.com",
      "https://assets.calendly.com",
      `${MONACO_VS_URL}/`,
    ]);
  });

  it("allows the code editor by its exact versioned path, not the whole CDN host", () => {
    expect(MONACO_VS_URL).toMatch(/^https:\/\/cdn\.jsdelivr\.net\/npm\/monaco-editor@\d+\.\d+\.\d+\/min\/vs$/);
    for (const source of Object.values(d).flat()) {
      expect(source).not.toBe("https://cdn.jsdelivr.net");
    }
  });

  it("keeps the directives that block plugins, <base> and framing", () => {
    expect(d["object-src"]).toEqual(["'none'"]);
    expect(d["base-uri"]).toEqual(["'self'"]);
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
  });
});

describe("enforcedPolicy", () => {
  // Changed from "only the three directives" (JITSU-268, script-src-attr): the enforced policy now has a fourth one. It
  // blocks inline event-handler attributes (onerror=, onclick=), the usual shape of an injected XSS payload, and costs
  // nothing: the console renders no inline handler attributes (checked on the live page: none), and React's own handlers
  // are not attributes. script-src itself stays report-only, because the console's analytics tags need inline scripts.
  it("is only the four directives that cost nothing", () => {
    expect(directives(enforcedPolicy)).toEqual({
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "frame-ancestors": ["'none'"],
      "script-src-attr": ["'none'"],
    });
  });

  it("blocks inline event-handler attributes but says nothing about script elements", () => {
    const d = directives(enforcedPolicy);
    expect(d["script-src-attr"]).toEqual(["'none'"]);
    // script-src and default-src are not enforced yet: GTM, the Meta and Twitter pixels, LogRocket and Datadog would break
    expect(d["script-src"]).toBeUndefined();
    expect(d["default-src"]).toBeUndefined();
  });
});

describe("the headers the console sends", () => {
  it("enforce enforcedPolicy and only report strictPolicy", async () => {
    const config = createRequire(import.meta.url)("../../next.config.js");
    const rules = await config.headers();
    const all = rules.flatMap((rule: { headers: { key: string; value: string }[] }) => rule.headers);
    const value = (key: string) => all.find((h: { key: string }) => h.key === key)?.value;
    expect(value("Content-Security-Policy")).toBe(enforcedPolicy);
    expect(value("Content-Security-Policy")).toContain("script-src-attr 'none'");
    expect(value("Content-Security-Policy-Report-Only")).toBe(strictPolicy);
  });
});

// An inline event-handler attribute in markup the console builds as a string (`<img onerror="...">`, `<button onclick=go()>`),
// or set through setAttribute, is blocked by script-src-attr 'none' without any visible error. What does not match: React's own
// `onClick={...}` props (not attributes), `data-onload="..."` (a data attribute), and names that only start with "on"
// (`onboarding`), because the name has to be one of the HTML event-handler attributes below. A quoted value matches anywhere; an
// unquoted one only inside an opening tag, so an assignment in code (`const onError = fn`, `window.onload = fn`) does not.
const EVENT_HANDLERS = [
  "abort",
  "afterprint",
  "animationcancel",
  "animationend",
  "animationiteration",
  "animationstart",
  "auxclick",
  "beforeinput",
  "beforeprint",
  "beforetoggle",
  "beforeunload",
  "begin",
  "blur",
  "cancel",
  "canplay",
  "canplaythrough",
  "change",
  "click",
  "close",
  "contextlost",
  "contextmenu",
  "contextrestored",
  "copy",
  "cuechange",
  "cut",
  "dblclick",
  "drag",
  "dragend",
  "dragenter",
  "dragleave",
  "dragover",
  "dragstart",
  "drop",
  "durationchange",
  "emptied",
  "end",
  "ended",
  "error",
  "focus",
  "focusin",
  "focusout",
  "formdata",
  "fullscreenchange",
  "gotpointercapture",
  "hashchange",
  "input",
  "invalid",
  "keydown",
  "keypress",
  "keyup",
  "languagechange",
  "load",
  "loadeddata",
  "loadedmetadata",
  "loadstart",
  "lostpointercapture",
  "message",
  "messageerror",
  "mousedown",
  "mouseenter",
  "mouseleave",
  "mousemove",
  "mouseout",
  "mouseover",
  "mouseup",
  "mousewheel",
  "offline",
  "online",
  "pagehide",
  "pageshow",
  "paste",
  "pause",
  "play",
  "playing",
  "pointercancel",
  "pointerdown",
  "pointerenter",
  "pointerleave",
  "pointermove",
  "pointerout",
  "pointerover",
  "pointerrawupdate",
  "pointerup",
  "popstate",
  "progress",
  "ratechange",
  "rejectionhandled",
  "repeat",
  "reset",
  "resize",
  "scroll",
  "scrollend",
  "securitypolicyviolation",
  "seeked",
  "seeking",
  "select",
  "selectionchange",
  "selectstart",
  "slotchange",
  "stalled",
  "storage",
  "submit",
  "suspend",
  "timeupdate",
  "toggle",
  "touchcancel",
  "touchend",
  "touchmove",
  "touchstart",
  "transitioncancel",
  "transitionend",
  "transitionrun",
  "transitionstart",
  "unhandledrejection",
  "unload",
  "volumechange",
  "waiting",
  "webkitanimationend",
  "webkitanimationiteration",
  "webkitanimationstart",
  "webkittransitionend",
  "wheel",
];
const NAMES = EVENT_HANDLERS.join("|");
const INLINE_HANDLER = new RegExp(
  `(?<![\\w.-])on(?:${NAMES})\\s*=\\s*\\\\?["'\`]` + // a quoted value, anywhere
    `|<[a-z][^<>]*?\\son(?:${NAMES})\\s*=\\s*[^\\s"'\`=<>{]` + // an unquoted value, inside an opening tag
    `|setAttribute\\(\\s*["'\`]on[a-z]+`,
  "i"
);

// Every inline handler in a source text, with the line it starts on. The pattern is matched against the whole text, not line by
// line: a quoted value or an attribute name that starts on the next line (`onclick=\n"go()"`, `setAttribute(\n"onclick"`) is
// the same handler, and formatters break lines like that.
const INLINE_HANDLERS = new RegExp(INLINE_HANDLER.source, "gi");
const inlineHandlers = (source: string) =>
  [...source.matchAll(INLINE_HANDLERS)].map(m => ({
    line: source.slice(0, m.index).split("\n").length,
    text: m[0].replace(/\s+/g, " ").slice(0, 60),
  }));

describe("the inline event-handler pattern", () => {
  it.each([
    '<img src=x onerror="alert(1)">',
    "<a onclick='go()'>x</a>",
    '`<button onclick="run()">`',
    'el.setAttribute("onclick", "run()")',
    "html += ' onmouseover=\"x\"'",
    // an unquoted value is valid HTML, and so are the less common event names
    "<button onclick=track()>x</button>",
    "<img src=x onerror=alert(1)>",
    '<video onloadedmetadata="updateDuration()"></video>',
    '<a\n  href="/x"\n  onclick=go()\n>x</a>',
    '<details ontoggle="t()"></details>',
    '<div onpointerrawupdate="p()"></div>',
    "`<form onsubmit=${handler}>`",
  ])("matches %s", sample => {
    expect(INLINE_HANDLER.test(sample)).toBe(true);
  });

  it.each([
    '<script async src="/p.js" data-onload="Loaded"></script>',
    "<Button onClick={() => run()}>x</Button>",
    "<Input onChange={e => set(e.target.value)} />",
    "xhr.onload = handler",
    'const onboarding = "yes"',
    'const online = "yes"',
    'const once = "x"',
    'el.setAttribute("data-onload", "x")',
    // assignments in code, and React props that only start with "on" or are not strings
    "const onError = (e: Error) => report(e)",
    "const onclick = handler",
    'el.onclick = "go()"',
    "window.onload = () => init()",
    '<Wizard onboarding="yes" />',
    '<Step onDone="next" />',
    "a < b && onclick = c",
  ])("does not match %s", sample => {
    expect(INLINE_HANDLER.test(sample)).toBe(false);
  });
});

describe("inlineHandlers", () => {
  it("finds a handler whose quoted value starts on the next line", () => {
    expect(inlineHandlers('<a onclick=\n  "go()">x</a>')).toHaveLength(1);
  });

  it("finds a setAttribute whose attribute name starts on the next line", () => {
    expect(inlineHandlers('el.setAttribute(\n  "onclick",\n  "go()"\n);')).toHaveLength(1);
  });

  it("reports the line a handler starts on and finds each one", () => {
    const source = "const a = 1;\nconst b = `<img onerror=\"x\">`;\n\nconst c = `<a\n onclick='y'>`;\n";
    expect(inlineHandlers(source).map(h => h.line)).toEqual([2, 5]);
  });

  it("finds nothing in React props, data attributes or ordinary names, also across lines", () => {
    expect(inlineHandlers("<Button\n  onClick={run}\n  onChange={e => set(e)}\n/>")).toEqual([]);
    expect(inlineHandlers('<script\n  data-onload="Loaded"\n></script>')).toEqual([]);
    expect(inlineHandlers('const onboarding =\n  "yes";')).toEqual([]);
  });
});

describe("the console source", () => {
  const root = path.resolve(__dirname, "../..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap(entry => {
      const full = path.join(dir, entry);
      if (entry === "node_modules" || entry === ".next" || entry === "__tests__") return [];
      if (statSync(full).isDirectory()) return files(full);
      return /\.(ts|tsx|js|jsx)$/.test(entry) && !/\.d\.ts$/.test(entry) ? [full] : [];
    });
  const all = ["pages", "components", "lib"].flatMap(d => files(path.join(root, d)));

  it("scans the code it is meant to scan", () => {
    expect(all.length).toBeGreaterThan(200);
    expect(all.some(f => f.endsWith(path.join("components", "TrackingIntegrationDocumentation", "Html.tsx")))).toBe(
      true
    );
  });

  // The guard behind the claim in the policy file, "the console renders no inline event-handler attribute". It reads the
  // console's own source: markup that comes from data (a tag a customer pastes in) or from third-party scripts is out of
  // its reach, which is why the policy is also seen in RUM.
  // Where a file quotes a handler without rendering it, it goes here with the reason. The list is meant to stay short.
  const ALLOWED: Record<string, string> = {
    [path.join("lib", "shared", "content-security-policy.js")]:
      "its comment quotes an example payload (<img src=x onerror=...>)",
  };

  it("renders no inline event-handler attribute in its own markup strings", () => {
    const hits = all.flatMap(file => {
      const rel = path.relative(root, file);
      if (ALLOWED[rel]) return [];
      return inlineHandlers(readFileSync(file, "utf8")).map(h => `${rel}:${h.line}: ${h.text}`);
    });
    expect(hits).toEqual([]);
  });

  it("allows only files that exist and do contain such a handler, so the list cannot go stale", () => {
    for (const rel of Object.keys(ALLOWED)) {
      expect(inlineHandlers(readFileSync(path.join(root, rel), "utf8")).length).toBeGreaterThan(0);
    }
  });
});
