// Content-Security-Policy of the console. Plain CommonJS so next.config.js can require it and the code editor can
// import the same Monaco URL.
//
// There is no nonce: the console's own pages (static and server rendered alike) contain no executable inline script, only
// `<script src>` of its own files and the non-executable `__NEXT_DATA__` JSON block. Without 'unsafe-inline' in
// script-src an injected <script> or event handler does not run, which is what a nonce would add. A per-request nonce
// would also mean rendering every page on request instead of serving static HTML.
//
// BUT (read on the live use.jitsu.com page, 25 Nov 2026): the console's own Jitsu tracker adds third-party tags at runtime,
// and they bring 8 executable inline scripts (GTM data layer, Meta and Twitter pixels) and scripts from
// www.googletagmanager.com, connect.facebook.net, static.ads-twitter.com, cdn.lr-ingest.io (LogRocket) and
// www.datadoghq-browser-agent.com. strictPolicy blocks all of them, so it cannot be enforced as it is: that is why only
// the directives that do not touch them (see enforcedPolicy) are enforced.
//
// `script-src-attr 'none'` is enforced and has no kill switch: it is a constant read when next.config.js is loaded, so taking it
// back means reverting, rebuilding and releasing. Tags that are edited outside this repo (a Google Tag Manager custom-HTML tag,
// or a Jitsu `tag` destination, which libs/jitsu-js writes with innerHTML) must not carry inline event-handler attributes
// (onload=, onclick=): the browser refuses them without any visible error. Attach the listener from a script instead.
// Neither policy has report-uri or report-to, so a violation shows up in the user's devtools and, where the console's RUM runs,
// as an error of source "report". The report-only policy also reports 'eval' being blocked on live pages (the source was not
// traced): that has to be settled before script-src can be enforced.

/**
 * @monaco-editor/react loads the editor from this path at runtime. It is pinned in CodeEditor so the policy and the
 * loader cannot drift apart, and only this path (not the whole jsdelivr host, where anyone can publish a file) may
 * run as a script.
 */
const MONACO_VS_URL = "https://cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/vs";
const MONACO_SOURCE = `${MONACO_VS_URL}/`;

const FIREBASE_SCRIPTS = "https://apis.google.com"; // signInWithPopup loads its gapi from here
const CALENDLY = "https://assets.calendly.com"; // import wizard booking widget
const FONT_STYLES = "https://fonts.googleapis.com"; // Inter
const FONT_FILES = "https://fonts.gstatic.com";

/**
 * Enforced: costs nothing, the console uses no plugins or <base>, is never framed, and renders no inline event-handler
 * attribute. `script-src-attr 'none'` blocks onerror=, onclick= and the like, the usual shape of an injected XSS payload
 * (<img src=x onerror=...>); React attaches its handlers with addEventListener, so nothing the console does depends on
 * them. The same page load that showed the analytics tags below had no such attribute at all. script-src itself is not
 * enforced yet: see strictPolicy.
 */
const enforcedPolicy = [
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "script-src-attr 'none'",
].join("; ");

/**
 * Report-only: the policy meant to be enforced once the browser console of a real deployment shows no violations.
 * Styles keep 'unsafe-inline' (antd injects <style> elements and style attributes).
 */
const strictPolicy = [
  "default-src 'self'",
  `script-src 'self' ${FIREBASE_SCRIPTS} ${CALENDLY} ${MONACO_SOURCE}`,
  `style-src 'self' 'unsafe-inline' ${FONT_STYLES} ${CALENDLY} ${MONACO_SOURCE}`,
  "img-src 'self' data: blob: https:",
  `font-src 'self' data: ${FONT_FILES} ${MONACO_SOURCE}`,
  "connect-src 'self' https: wss:",
  "frame-src https:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https:",
  "frame-ancestors 'none'",
].join("; ");

module.exports = { MONACO_VS_URL, enforcedPolicy, strictPolicy };
