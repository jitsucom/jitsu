import { describe, expect, it } from "vitest";
import { isLocalCliRedirect, isLocalPath, resolveBackTo, validateReturnUrl } from "../../lib/auth-redirect";

describe("isLocalCliRedirect", () => {
  it("accepts the local callback server of jitsu-cli", () => {
    expect(isLocalCliRedirect("http://localhost:1234/")).toBe(true);
    expect(isLocalCliRedirect("http://localhost:51234/callback")).toBe(true);
  });

  it("rejects a localhost url smuggled into the fragment or query of another host", () => {
    expect(isLocalCliRedirect("https://evil.example/#http://localhost:1234/")).toBe(false);
    expect(isLocalCliRedirect("https://evil.example/?next=http://localhost:1234/")).toBe(false);
    expect(isLocalCliRedirect("https://evil.example/http://localhost:1234/")).toBe(false);
  });

  it("rejects hosts that only start with localhost or carry credentials", () => {
    expect(isLocalCliRedirect("http://localhost:1234@evil.example/")).toBe(false);
    expect(isLocalCliRedirect("http://localhost.evil.example:1234/")).toBe(false);
    expect(isLocalCliRedirect("http://localhost:1234.evil.example/")).toBe(false);
  });

  it("rejects redirects that could change the target once a query is appended", () => {
    expect(isLocalCliRedirect("http://localhost:1234/#frag")).toBe(false);
    expect(isLocalCliRedirect("http://localhost:1234/?a=b")).toBe(false);
    expect(isLocalCliRedirect("http://localhost:1234/\\evil.example")).toBe(false);
  });

  it("rejects empty and non-http values", () => {
    expect(isLocalCliRedirect("")).toBe(false);
    expect(isLocalCliRedirect("https://localhost:1234/")).toBe(false);
    expect(isLocalCliRedirect("javascript:alert(1)")).toBe(false);
  });
});

// A return URL is put in a redirect. Browsers read a backslash as a slash and drop tabs and newlines from a URL, so
// "/\\evil.example" and "/<tab>/evil.example" are the same as "//evil.example": another host.
describe("isLocalPath", () => {
  it("accepts paths on this origin, with a query or a fragment", () => {
    for (const path of ["/", "/workspace1", "/workspace1/syncs?id=a&b=c", "/a/b/c#frag", "/a%2Fb", "/with space/x"]) {
      expect(isLocalPath(path), path).toBe(true);
    }
  });

  it("rejects what a browser reads as another host", () => {
    const attacks = [
      "//evil.example",
      "//evil.example/path",
      "/\\evil.example",
      "/\\\\evil.example",
      "/\\/evil.example",
      "//\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "/\t\\evil.example",
      "/\u0000/evil.example",
      "/\u001f/evil.example",
      "/\u007f/evil.example",
    ];
    for (const url of attacks) {
      expect(isLocalPath(url), JSON.stringify(url)).toBe(false);
    }
  });

  it("rejects absolute and scheme urls, and anything that does not start with a slash", () => {
    for (const url of [
      "",
      "https://evil.example",
      "http://localhost:3000/",
      "javascript:alert(1)",
      "evil.example",
      " /x",
      "x/y",
    ]) {
      expect(isLocalPath(url), JSON.stringify(url)).toBe(false);
    }
  });
});

describe("isLocalPath against the URL parser", () => {
  const base = "https://console.example";

  it("the attack is real: a parser resolves these to another host", () => {
    expect(new URL("/\\evil.example", base).host).toBe("evil.example");
    expect(new URL("/\t/evil.example", base).host).toBe("evil.example");
    expect(new URL("//evil.example", base).host).toBe("evil.example");
  });

  it("whatever it accepts resolves to this origin: every path of the form /xy and /xyz over ASCII", () => {
    const chars = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
    let accepted = 0;
    for (const a of chars) {
      for (const b of chars) {
        for (const url of [`/${a}${b}`, `/${a}${b}x`, `/x${a}${b}`]) {
          if (isLocalPath(url)) {
            accepted++;
            expect(new URL(url, base).origin, JSON.stringify(url)).toBe(base);
          }
        }
      }
    }
    // it is not a rule that rejects everything
    expect(accepted).toBeGreaterThan(10000);
  });
});

describe("validateReturnUrl", () => {
  it("returns a path on this origin as it is", () => {
    expect(validateReturnUrl("/workspace1/syncs?id=a")).toBe("/workspace1/syncs?id=a");
    expect(validateReturnUrl("/")).toBe("/");
  });

  it("sends the auth pages to the root", () => {
    expect(validateReturnUrl("/signin")).toBe("/");
    expect(validateReturnUrl("/signup?x=1")).toBe("/");
    expect(validateReturnUrl("/reset-password")).toBe("/");
  });

  it("drops a url that could leave the origin", () => {
    for (const url of [
      "//evil.example",
      "/\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "https://evil.example",
      "",
    ]) {
      expect(validateReturnUrl(url), JSON.stringify(url)).toBeUndefined();
    }
  });
});

describe("resolveBackTo", () => {
  const base = "https://console.example";

  it("builds the workspace path for a path on this origin, query and fragment included", () => {
    expect(resolveBackTo("ws1", "/destinations")).toBe("/ws1/destinations");
    expect(resolveBackTo("ws1", "/connections?id=a&b=c")).toBe("/ws1/connections?id=a&b=c");
    expect(resolveBackTo("cl9abc", "/syncs/edit?id=x#top")).toBe("/cl9abc/syncs/edit?id=x#top");
  });

  it("returns undefined when there is no usable value, so the caller keeps its own fallback", () => {
    for (const value of [undefined, null, "", ["/a", "/b"], 5, {}]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("refuses a value that is not a path on this origin", () => {
    for (const value of [
      "//evil.example",
      "/\\evil.example",
      "https://evil.example",
      "http://localhost:3000/x",
      "evil.example",
      "javascript:alert(1)",
      " /x",
      "x/y",
    ]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("refuses control characters anywhere in the value: a browser drops tabs and newlines from a URL", () => {
    for (const value of ["/\t", "/a\tb", "/a\nb", "/a\rb", "/a\u0000b", "/a\u007fb", "/a?x=\t", "/a#\n", "/\t/x"]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("refuses a value with a dot segment, written plain or percent-encoded: it must stay under the workspace prefix", () => {
    for (const value of [
      "/..",
      "/../x",
      "/a/../../x",
      "/./x",
      "/%2e%2e/x",
      "/.%2E/x",
      "/a/%2e%2e/%2e%2e/x",
      "/a/..?x=1",
      "/%2E",
    ]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBeUndefined();
    }
  });

  // Next reads a bracketed segment of the path as a route parameter and fills it in from the query of the same address, after
  // the check: "[a]" with "?a=.." becomes "..", a parent segment that the check on the raw string never saw.
  it("refuses a route template in the path: Next fills a bracketed segment in from the query, after this check", () => {
    for (const value of [
      "/[a]/x?a=..",
      "/[...a]/x?a=..&a=..",
      "/[[...a]]/x",
      "/[a]/[b]/x?a=..&b=",
      "/x/[a]",
      "/%5Ba%5D/x",
      "/%5ba%5d/x",
      "/a%5B",
      "/x]",
      "/[",
    ]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("accepts square brackets after the path has ended, in the query or the fragment", () => {
    for (const value of ["/a?filter[]=1", "/a?x=[1,2]", "/a#[top]", "/a/b?ids[0]=x#frag[1]"]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBe(`/ws1${value}`);
    }
  });

  it("accepts a dot inside a name, and a dot segment after the query starts", () => {
    for (const value of ["/file.name", "/a..b", "/a/.hidden", "/a?next=/../x", "/a#/../x"]) {
      expect(resolveBackTo("ws1", value), JSON.stringify(value)).toBe(`/ws1${value}`);
    }
  });

  it("whatever it accepts stays on this origin, under the workspace prefix: every value of up to four characters from the hostile alphabet", () => {
    const alphabet = [".", "/", "\t", "\n", "\r", "\\", "%", "2", "e", "E", "x", "?", "#", ":", "[", "]", "5", "B"];
    let accepted = 0;
    const walk = (prefix: string, depth: number) => {
      const value = `/${prefix}`;
      const result = resolveBackTo("ws1", value);
      if (result !== undefined) {
        accepted++;
        const url = new URL(result, base);
        expect(url.origin, JSON.stringify(result)).toBe(base);
        expect(url.pathname === "/ws1" || url.pathname.startsWith("/ws1/"), JSON.stringify(result)).toBe(true);
        // and the path has no route template for Next to fill in
        const path = result.split(/[?#]/, 1)[0];
        expect(/[[\]]|%5b|%5d/i.test(path), JSON.stringify(result)).toBe(false);
      }
      if (depth > 0) {
        for (const c of alphabet) walk(prefix + c, depth - 1);
      }
    };
    walk("", 4);
    // it is not a rule that rejects everything
    expect(accepted).toBeGreaterThan(1000);
  });
});
