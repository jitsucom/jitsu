import disposableDomains from "./disposable-email-domains.json";

/**
 * Disposable (throwaway) email domains, from the CC0-licensed list at
 * https://github.com/disposable-email-domains/disposable-email-domains
 * (disposable_email_blocklist.conf, commit c08bf2d289b4, 15 Dec 2026).
 *
 * Server-only: the list is large and must not reach the browser bundle.
 * To refresh it, regenerate disposable-email-domains.json from the upstream
 * file as a sorted, lowercase, de-duplicated JSON array.
 */
const domains: ReadonlySet<string> = new Set(disposableDomains as string[]);

const MAX_DOMAIN_LENGTH = 253;

/**
 * Whether the email's domain, or any parent domain of it, is a known
 * disposable domain. `user@mx.example.com` matches a listed `example.com`.
 * The top-level label alone is never checked.
 */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) {
    return false;
  }
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  // DNS names are at most 253 characters. Anything longer is not a real
  // address, and the bound keeps this check cheap on untrusted input.
  if (domain.length > MAX_DOMAIN_LENGTH) {
    return false;
  }
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    if (domains.has(labels.slice(i).join("."))) {
      return true;
    }
  }
  return false;
}
