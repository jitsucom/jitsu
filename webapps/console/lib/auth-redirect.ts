import { NextRouter } from "next/router";

/**
 * Utility functions for handling return URLs during authentication flows
 */

/**
 * Captures the current URL and returns it as a callback URL for authentication
 * @param router Next.js router instance
 * @returns callback URL to redirect to after authentication
 */
export function captureReturnUrl(router: NextRouter): string {
  // Don't redirect back to auth-related pages
  const authPaths = ["/signin", "/signup", "/reset-password"];
  const currentPath = router.asPath;

  if (authPaths.some(path => currentPath.startsWith(path))) {
    return "/"; // Redirect to home if on auth page
  }

  // Use the full current path including query parameters
  return currentPath;
}

/**
 * Extracts return URL from various sources (query params, headers, etc.)
 * @param req Next.js API request
 * @returns return URL or null if none found
 */
export function extractReturnUrl(req: any): string | null {
  // Check for explicit callbackUrl parameter
  if (req.query?.callbackUrl) {
    return req.query.callbackUrl as string;
  }
  return null;
}

/**
 * True for a path on this origin: it starts with a single "/" and cannot be read as another host.
 */
export function isLocalPath(url: string): boolean {
  if (!url.startsWith("/") || url.startsWith("//")) {
    return false;
  }
  // A browser reads a backslash as a slash, and drops tabs and newlines from a URL: "/\evil.example" and
  // "/<tab>/evil.example" both mean "//evil.example", another host. No path of ours has either.
  if (/[\\\u0000-\u001f\u007f]/.test(url)) {
    return false;
  }
  // and whatever it is, it has to resolve to this origin. Once the checks above pass the parser always keeps the base origin
  // (a brute force over hostile strings found none that leaves it), so this is defence in depth and has no test of its own.
  // A raw backslash is refused anywhere in the string, also after "?" or "#": such a deep link falls back to "/" after sign-in,
  // which is the safe side, and nothing in the console builds one.
  try {
    return new URL(url, "http://local.invalid").origin === "http://local.invalid";
  } catch {
    return false;
  }
}

/**
 * Validates and sanitizes a return URL
 * we do not allow absolute URLs to prevent open redirects
 * @param returnUrl URL to validate
 * @returns sanitized URL or null if invalid
 */
export function validateReturnUrl(returnUrl: string): string | undefined {
  if (!returnUrl) {
    return;
  }

  // Allow relative URLs
  if (isLocalPath(returnUrl)) {
    // Ensure it's not an auth page
    const authPaths = ["/signin", "/signup", "/reset-password"];
    if (authPaths.some(path => returnUrl.startsWith(path))) {
      return "/";
    }
    return returnUrl;
  }
}

/**
 * Checks that a redirect target is the local callback server started by jitsu-cli.
 * The whole string must match: an unanchored check lets `https://evil/#http://localhost:1234/`
 * through, and the CLI key then goes to the attacker's host
 * @param redirect value of the `redirect` query parameter
 */
export function isLocalCliRedirect(redirect: string): boolean {
  return /^http:\/\/localhost:\d{4,5}\/[^#?\\\s]*$/.test(redirect);
}

/**
 * Performs a safe redirect to the return URL
 * @param router Next.js router instance
 * @param returnUrl URL to redirect to
 */
export function safeRedirect(router: NextRouter, returnUrl: string | null): void {
  const validatedUrl = validateReturnUrl(returnUrl || "/");
  const finalUrl = validatedUrl || "/";

  console.log(`Redirecting to: ${finalUrl}`);

  router.push(finalUrl);
}

/**
 * Adds return URL parameter to a signin URL
 * @param signinUrl Base signin URL
 * @param returnUrl Return URL to preserve
 * @returns signin URL with return URL parameter
 */
export function addReturnUrlToSignin(signinUrl: string, returnUrl: string | null): string {
  if (!returnUrl) {
    return signinUrl;
  }

  const validatedUrl = validateReturnUrl(returnUrl);
  if (!validatedUrl || validatedUrl === "/") {
    return signinUrl;
  }

  const url = new URL(signinUrl, window.location.origin);
  url.searchParams.set("callbackUrl", validatedUrl);
  return url.toString();
}

/**
 * The path to open for a `backTo` query value: the workspace prefix followed by the value, or undefined when the value is
 * missing or not safe to follow (the caller then keeps its own fallback, such as the list page or router.back()).
 *
 * A `backTo` comes from the address bar, so it is the caller of the page who chooses it. The workspace prefix in front of it
 * does not make it safe: a dot segment climbs out of the prefix, and a browser drops tabs and newlines from a URL, so a
 * value built from them can turn "/<workspace>/..", then a gap, then "/host" into a protocol-relative URL of another host.
 * The value therefore has to be a path on this origin (no control characters, no backslash, no "//"), has to have no dot
 * segment and no square bracket in its path (plain or percent-encoded), and has to resolve under the workspace prefix.
 */
export function resolveBackTo(slugOrId: string, backTo: unknown): string | undefined {
  if (typeof backTo !== "string" || !isLocalPath(backTo)) {
    return undefined;
  }
  for (const segment of backTo.split(/[?#]/, 1)[0].split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (decoded === "." || decoded === "..") {
      return undefined;
    }
    // Next reads a bracketed segment of a path as a route parameter and fills it in from the query of the same address when it
    // resolves the destination, after this check: "/[a]/x?a=.." becomes "/<workspace>/../x". No path of ours has a bracket.
    if (/[[\]]/.test(decoded)) {
      return undefined;
    }
  }
  const target = `/${slugOrId}${backTo}`;
  try {
    const base = "http://local.invalid";
    const prefix = new URL(`/${slugOrId}`, base).pathname;
    const resolved = new URL(target, base);
    if (resolved.origin !== base || !(resolved.pathname === prefix || resolved.pathname.startsWith(`${prefix}/`))) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return target;
}
