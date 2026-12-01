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

// An inline event-handler attribute in markup the console builds as a string (`<img onerror="...">`), or set through
// setAttribute, is blocked by script-src-attr 'none' without any visible error. React's own `onClick={...}` props are not
// attributes and do not match: the pattern needs a quote right after the `=`, no word character or `-` before `on`
// (`data-onload="..."` is a data attribute), and a real HTML event name (a variable called `onboarding` is not one).
const EVENTS =
  "error|load|click|dblclick|auxclick|mouse\\w+|key\\w+|focus\\w*|blur|change|input|beforeinput|submit|reset|select|invalid|" +
  "scroll|wheel|touch\\w+|pointer\\w+|drag\\w*|drop|toggle|animation\\w+|transition\\w+|copy|cut|paste|contextmenu|resize|" +
  "unload|beforeunload|hashchange|popstate|message|storage|abort|play|pause|ended|canplay|volumechange";
const INLINE_HANDLER = new RegExp(
  `(?<![\\w-])on(?:${EVENTS})\\s*=\\s*\\\\?["'\`]|setAttribute\\(\\s*["'\`]on[a-z]+`,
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
  it("renders no inline event-handler attribute in its own markup strings", () => {
    const hits = all.flatMap(file =>
      inlineHandlers(readFileSync(file, "utf8")).map(h => `${path.relative(root, file)}:${h.line}: ${h.text}`)
    );
    expect(hits).toEqual([]);
  });
});
