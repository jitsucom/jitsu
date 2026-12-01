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
const HANDLER_NAMES = new Set(EVENT_HANDLERS);

// Where a quoted attribute value ends: the next `q` that is not inside a template expression. A template expression (`${ ... }`) is
// skipped as a whole, past the quotes and braces it contains (`title="${format("Save")}"`), because the first quote inside it is not
// the end of the value. -1 when there is no end within `limit`.
function closingQuote(source: string, from: number, q: string, limit: number): number {
  let i = from;
  while (i < limit) {
    const c = source[i];
    if (c === q) return i;
    if (c === "$" && source[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < limit && depth > 0) {
        const d = source[i];
        if (d === "{") depth++;
        else if (d === "}") depth--;
        else if (d === '"' || d === "'" || d === "`") {
          const end = source.indexOf(d, i + 1); // a string inside the expression: skipped as a whole
          if (end < 0 || end >= limit) return -1;
          i = end;
        }
        i++;
      }
      continue;
    }
    i++;
  }
  return -1;
}

// Reads the opening tag that starts at `start` (the "<") the way a browser does: an attribute value in quotes is one unit, so a
// ">" or the text "onclick=x" inside `title="..."` is not part of the tag's syntax. Returns where the tag ends and the handler
// attributes in it, or undefined when this is not an HTML tag (a comparison, a generic type, a JSX prop with an expression),
// which is then left alone. Attribute names are restricted to what real ones look like, so code is not mistaken for a tag.
function readTag(source: string, start: number) {
  const limit = Math.min(source.length, start + 4000);
  const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r";
  let i = start + 1;
  while (i < limit && /[\w:.-]/.test(source[i])) i++;
  const hits: { index: number; text: string }[] = [];
  while (i < limit) {
    while (i < limit && isSpace(source[i])) i++;
    const c = source[i];
    if (c === ">") return { end: i + 1, hits };
    if (c === "/") {
      i++;
      continue;
    }
    const nameStart = i;
    while (i < limit && /[\w:.@$\-{}[\]]/.test(source[i])) i++;
    if (i === nameStart) return undefined; // not an attribute name: this is code, or a "<" in text
    const name = source.slice(nameStart, i).toLowerCase();
    let j = i;
    while (j < limit && isSpace(source[j])) j++;
    if (source[j] !== "=") continue; // an attribute without a value
    j++;
    while (j < limit && isSpace(source[j])) j++;
    // a quote, possibly escaped by a backslash when the markup sits in a JS string ( onclick=\"go()\" )
    const q = source[j] === "\\" ? source[j + 1] : source[j];
    const quoted = q === '"' || q === "'" || q === "`";
    let valueStart = j;
    if (quoted) {
      valueStart = j + (source[j] === "\\" ? 2 : 1);
      const close = closingQuote(source, valueStart, q, limit);
      if (close < 0 || close >= limit) return undefined;
      i = close + 1;
    } else {
      while (i < limit && j < limit && !isSpace(source[j]) && source[j] !== ">") j++;
      if (j === valueStart) return undefined;
      i = j;
    }
    // an unquoted value that starts with "{" is a JSX expression (a prop), not an HTML attribute; "${" is a template placeholder
    const jsxExpression = !quoted && source[valueStart] === "{";
    if (name.startsWith("on") && HANDLER_NAMES.has(name.slice(2)) && !jsxExpression) {
      hits.push({ index: nameStart, text: source.slice(nameStart, Math.min(i, nameStart + 60)) });
    }
  }
  return undefined;
}

// A handler written outside any tag: markup built up piece by piece (`html += ' onmouseover="x"'`), and setAttribute.
const LOOSE_HANDLER = new RegExp(
  `(?<![\\w.-])on(?:${[...HANDLER_NAMES].join("|")})\\s*=\\s*\\\\?["'\`]|setAttribute\\(\\s*["'\`]on(?:${[
    ...HANDLER_NAMES,
  ].join("|")})["'\`]`,
  "gi"
);

// Every inline handler in a source text, with the line it starts on. The text is read as a whole, not line by line: a value or a
// name on the next line is the same handler, and formatters break lines like that.
const inlineHandlers = (source: string) => {
  const found: { index: number; text: string }[] = [];
  const spans: [number, number][] = [];
  let tagEnd = 0;
  for (const m of source.matchAll(/<[a-z]/gi)) {
    if (m.index! < tagEnd) continue; // inside a tag that was already read
    const tag = readTag(source, m.index!);
    if (!tag) continue;
    found.push(...tag.hits);
    spans.push([m.index!, tag.end]);
    tagEnd = tag.end;
  }
  // what is outside the tags that were read: the tags are blanked (newlines kept) so a quoted value in them is not read twice
  let outside = "";
  let from = 0;
  for (const [a, b] of spans) {
    outside += source.slice(from, a) + source.slice(a, b).replace(/[^\n]/g, " ");
    from = b;
  }
  outside += source.slice(from);
  for (const m of outside.matchAll(LOOSE_HANDLER)) {
    found.push({ index: m.index!, text: m[0].replace(/\s+/g, " ").slice(0, 60) });
  }
  return found
    .sort((x, y) => x.index - y.index)
    .map(h => ({ line: source.slice(0, h.index).split("\n").length, text: h.text.replace(/\s+/g, " ") }));
};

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
    expect(inlineHandlers(sample).length).toBeGreaterThan(0);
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
    expect(inlineHandlers(sample)).toEqual([]);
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

describe("inlineHandlers reads attributes the way the browser does: a quoted value is one unit", () => {
  it.each([
    '<a title="Use onclick=save()">x</a>',
    "<a title='say onclick=\"go()\" to run it'>x</a>",
    '<a title="onclick=go()" href="/x">x</a>',
    '<div data-help="set onerror=handler on the img">x</div>',
    '`<a title="Use onclick=save() here">${label}</a>`',
    '<a\n  title="two\nonclick=go()\nlines">x</a>',
  ])("does not match text inside a quoted attribute value: %s", sample => {
    expect(inlineHandlers(sample)).toEqual([]);
  });

  it.each([
    '<a title="Amount > limit" onclick=save()>x</a>',
    '<a title="Amount > limit" onclick="save()">x</a>',
    "<a title='a > b' onmouseover=go()>x</a>",
    '<a href="/x?a=1&b=2" title="x" onclick=go()>x</a>',
    '`<a title="${t}" onclick=${handler}>x</a>`',
    '<img alt="a > b" src="/x.png" onerror=alert(1)>',
  ])("matches a real handler that follows a quoted value, also one containing > : %s", sample => {
    expect(inlineHandlers(sample)).toHaveLength(1);
  });

  it.each([
    // names are not case sensitive in HTML
    '<a ONCLICK="go()">x</a>',
    "<a onClick=go()>x</a>",
    // markup inside a JS string, with escaped quotes around a value that contains >
    '<a title=\\"a > b\\" onclick=go()>x</a>',
    "<a title=\\'a > b\\' onclick=\\'go()\\'>x</a>",
    // a comparison before markup in the same source must not swallow the markup
    "if (a<b) { html = '<i onclick=\"x\">y</i>'; } const t = c>d;",
    "const ok = x<y && z>w; el.innerHTML = `<p onmouseover=${f}>t</p>`;",
  ])("matches %s", sample => {
    expect(inlineHandlers(sample)).toHaveLength(1);
  });

  it("finds a handler at the end of a long tag, up to the 3000 characters of attributes that real markup can have", () => {
    const attrs = 'data-x="1" '.repeat(270); // about 3000 characters
    expect(inlineHandlers(`<a ${attrs} onclick=go()>x</a>`)).toHaveLength(1);
  });

  it.each([
    // a tag that is only text inside a quoted value is not a tag
    '<a title="see <b onclick=go()> for details">x</a>',
    "<a title='<img onerror=alert(1)>'>x</a>",
  ])("does not read a tag that sits inside a quoted attribute value: %s", sample => {
    expect(inlineHandlers(sample)).toEqual([]);
  });

  it("reports one hit per handler and the line it is on", () => {
    const source = '<a title="Amount > limit"\n  onclick=save()\n  onmouseover="go()">x</a>';
    expect(inlineHandlers(source).map(h => h.line)).toEqual([2, 3]);
  });

  it("does not let a tag that is not HTML (a comparison, a generic type) hide or invent a handler", () => {
    expect(inlineHandlers("if (a<b && c>d) {}\nconst x: Array<string> = [];")).toEqual([]);
    expect(inlineHandlers("const a = 1 < 2;\nel.innerHTML = '<b onclick=\"x\">y</b>';")).toHaveLength(1);
  });
});

describe("inlineHandlers reads template expressions in quoted values and complete names in setAttribute", () => {
  it.each([
    // a quote inside a template expression is not the end of the attribute value
    '<button title="${formatTitle("Save")}" onclick=save()>x</button>',
    "<a title='${f('x')}' onclick=\"go()\">x</a>",
    '<a title="${items.map(i => { return "x"; })}" onclick=go()>x</a>',
    '<a title="a ${b("c")} d" onmouseover=go()>x</a>',
    '<a title="${a("1")}" alt="${b("2")}" onclick=go()>x</a>',
    // a brace of its own inside the expression, with a quoted string after it: the expression ends at the matching brace
    '<a title="${a({ k: 1 }) + "z"}" onclick=go()>x</a>',
    // a brace inside a string inside the expression is not the end of the expression
    '<a title="${t("}")}" onclick=go()>x</a>',
  ])("finds the handler that follows a value with an expression: %s", sample => {
    expect(inlineHandlers(sample)).toHaveLength(1);
  });

  it.each([
    '<a title="${t("onclick=x")}" href="/y">x</a>',
    '<a title="${t("Save")}" href="/y">x</a>',
    '<a title="${t(`onclick="x"`)}">x</a>',
  ])("does not read text inside a template expression as an attribute: %s", sample => {
    expect(inlineHandlers(sample)).toEqual([]);
  });

  it.each([
    'el.setAttribute("onboarding", "complete")',
    'el.setAttribute("on", "x")',
    'el.setAttribute("onclicks", "x")',
    "el.setAttribute('online', 'x')",
    'el.setAttribute("onerrorhandler", "x")',
  ])("does not match setAttribute of a name that only starts with on: %s", sample => {
    expect(inlineHandlers(sample)).toEqual([]);
  });

  it.each([
    'el.setAttribute("onclick", "x")',
    "el.setAttribute('ONERROR', 'x')",
    'el.setAttribute(\n  "onload",\n  "x"\n)',
    "el.setAttribute(`onmouseover`, `x`)",
  ])("matches setAttribute of a complete handler name: %s", sample => {
    expect(inlineHandlers(sample)).toHaveLength(1);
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
