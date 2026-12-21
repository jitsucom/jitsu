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
