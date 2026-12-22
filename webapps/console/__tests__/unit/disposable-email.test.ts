import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { isDisposableEmail } from "../../lib/server/disposable-email";
import domains from "../../lib/server/disposable-email-domains.json";

describe("isDisposableEmail", () => {
  it("matches a listed domain, its subdomains, any case and a trailing dot", () => {
    for (const email of [
      "a@mailinator.com",
      "a@MAILINATOR.COM",
      "a@mx.mailinator.com",
      "a@deep.mx.mailinator.com",
      "a@mailinator.com.",
      " a@mailinator.com ",
      "weird@name@mailinator.com",
    ]) {
      expect(isDisposableEmail(email), email).toBe(true);
    }
  });

  it("does not match unlisted domains, look-alikes or the top-level label alone", () => {
    for (const email of [
      "a@gmail.com",
      "a@jitsu.com",
      "a@company.dev",
      "a@xmailinator.com",
      "a@mailinator.com.example.org",
      "a@com",
      "not-an-email",
      "",
    ]) {
      expect(isDisposableEmail(email), email).toBe(false);
    }
  });
});

describe("isDisposableEmail with internationalized domains", () => {
  it("matches the Unicode form of a domain listed in Punycode", () => {
    expect(isDisposableEmail("a@xn--5nx.cc")).toBe(true);
    expect(isDisposableEmail("a@\u7075.cc")).toBe(true);
    expect(isDisposableEmail("a@mx.\u7075.cc")).toBe(true);
  });
});

describe("isDisposableEmail on untrusted input", () => {
  it("returns quickly for a huge address and still matches a long valid one", () => {
    const huge = `x@${"a.".repeat(200_000)}mailinator.com`;
    const start = Date.now();
    expect(isDisposableEmail(huge)).toBe(false);
    expect(Date.now() - start).toBeLessThan(200);
    // 63-character labels, the domain stays under the 253-character DNS limit
    const label = "a".repeat(63);
    const longValid = `x@${label}.${label}.${label}.mailinator.com`;
    expect(longValid.length - 2).toBeLessThanOrEqual(253);
    expect(isDisposableEmail(longValid)).toBe(true);
  });
});

describe("disposable-email-domains.json", () => {
  it("is a sorted, unique, lowercase list of domains", () => {
    const list = domains as string[];
    expect(list.length).toBeGreaterThan(10000);
    expect([...list].sort()).toEqual(list);
    expect(new Set(list).size).toBe(list.length);
    for (const d of list) {
      expect(d, d).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);
    }
  });

  it("does not contain mainstream providers or our own domain", () => {
    const list = new Set(domains as string[]);
    for (const d of ["gmail.com", "outlook.com", "yahoo.com", "icloud.com", "proton.me", "jitsu.com"]) {
      expect(list.has(d), d).toBe(false);
    }
  });

  it("is imported only by server code, so it never reaches the browser bundle", () => {
    const root = join(__dirname, "../..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", ".next", "__tests__"].includes(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          walk(path);
        } else if (/\.(ts|tsx)$/.test(name) && /disposable-email(-domains)?["']/.test(readFileSync(path, "utf8"))) {
          const rel = relative(root, path);
          if (!rel.startsWith("lib/server/") && !rel.startsWith("lib/nextauth.config.ts")) offenders.push(rel);
        }
      }
    };
    for (const dir of ["lib", "pages", "components"]) walk(join(root, dir));
    expect(offenders).toEqual([]);
  });
});
