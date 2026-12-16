// Validation for the embedded workbench browser. Kept free of Electron
// imports so the main process and the tests share one implementation.

/** In-memory session partition: nothing the browser stores survives a restart. */
export const BROWSER_PARTITION = "penguin-workbench-browser";

export const BROWSER_URL_MAX_LENGTH = 8192;
const BOUNDS_MAX = 100_000;

export interface BrowserBounds { x: number; y: number; width: number; height: number }

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::\d{1,5})?(?:[/?#]|$)/i;
const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// Schemes written without "//" that must be refused rather than read as a host.
const OPAQUE_SCHEME = /^(?:about|blob|chrome|chrome-extension|data|devtools|file|filesystem|javascript|mailto|tel|view-source|ws|wss|ftp):/i;

/**
 * Turn address-bar input into an absolute http(s) URL or throw. Input without
 * a scheme gets `http://` for loopback hosts and `https://` otherwise.
 */
export function normalizeBrowserUrl(input: unknown): string {
  if (typeof input !== "string") throw new Error("Enter a web address.");
  const text = input.trim();
  if (!text || text.length > BROWSER_URL_MAX_LENGTH || /[\u0000-\u001f\u007f\s]/.test(text)) {
    throw new Error("Enter a web address without spaces.");
  }
  let candidate = text;
  if (LOCAL_HOST.test(text)) candidate = `http://${text}`;
  else if (OPAQUE_SCHEME.test(text)) throw new Error("Only http and https addresses can be opened.");
  else if (!EXPLICIT_SCHEME.test(text)) candidate = `https://${text}`;
  let parsed: URL;
  try { parsed = new URL(candidate); }
  catch { throw new Error("Enter a valid web address."); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https addresses can be opened.");
  }
  if (!parsed.hostname) throw new Error("Enter a valid web address.");
  if (parsed.username || parsed.password) throw new Error("Addresses with embedded credentials are not allowed.");
  return parsed.href;
}

/**
 * True when the browser may load `url` as a top-level page: http(s) only,
 * and never one of `blockedOrigins` (the desktop's own API server).
 */
export function isAllowedBrowserUrl(url: string, blockedOrigins: readonly string[] = []): boolean {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { return false; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return !blockedOrigins.some((origin) => sameLocalOrigin(parsed, origin));
}

/**
 * Whether `url` reaches `blocked`. Loopback servers answer on every loopback
 * name, so `localhost`, `127.x.y.z`, `[::1]`, `0.0.0.0` and IPv4-mapped forms
 * of a blocked loopback origin are blocked too, not only its exact spelling.
 */
function sameLocalOrigin(url: URL, blocked: string): boolean {
  if (url.origin === blocked) return true;
  let target: URL;
  try { target = new URL(blocked); }
  catch { return false; }
  const port = (value: URL) => value.port || (value.protocol === "https:" ? "443" : "80");
  return isLoopbackAlias(target.hostname) && isLoopbackAlias(url.hostname) && port(url) === port(target);
}

function isLoopbackAlias(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "[::]" ||
    host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/.test(host);
}

/**
 * True when the browser session may issue a (sub)resource request. Adds
 * WebSockets and inline data/blob resources to the page rules, still never
 * the desktop's own server.
 */
export function isAllowedBrowserRequest(url: string, blockedOrigins: readonly string[] = []): boolean {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { return false; }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") return true;
  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
    const origin = new URL(`${parsed.protocol === "ws:" ? "http:" : "https:"}//${parsed.host}`);
    return !blockedOrigins.some((blocked) => sameLocalOrigin(origin, blocked));
  }
  return isAllowedBrowserUrl(url, blockedOrigins);
}

/**
 * Validate renderer bounds and convert them to window DIPs.
 *
 * Input is in CSS pixels relative to the renderer viewport's top-left corner
 * (`Element.getBoundingClientRect()`). Multiplying by the renderer zoom factor
 * gives DIPs relative to the window content area, the space
 * `WebContentsView.setBounds` uses. The result is rounded and clamped to the
 * content area.
 */
export function normalizeBrowserBounds(input: unknown, zoomFactor: number,
  content: { width: number; height: number }): BrowserBounds {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Bounds must be an object.");
  const value = input as Record<string, unknown>;
  const numbers = ["x", "y", "width", "height"].map((key) => value[key]);
  if (!numbers.every((number) => typeof number === "number" && Number.isFinite(number) && Math.abs(number) <= BOUNDS_MAX)) {
    throw new Error("Bounds need finite x, y, width and height numbers.");
  }
  const [x, y, width, height] = numbers as number[];
  if (width < 0 || height < 0) throw new Error("Bounds width and height cannot be negative.");
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const maxWidth = Math.max(0, Math.floor(content.width));
  const maxHeight = Math.max(0, Math.floor(content.height));
  const left = Math.round(x * zoom);
  const top = Math.round(y * zoom);
  const right = Math.round((x + width) * zoom);
  const bottom = Math.round((y + height) * zoom);
  const clampedLeft = Math.min(Math.max(left, 0), maxWidth);
  const clampedTop = Math.min(Math.max(top, 0), maxHeight);
  return {
    x: clampedLeft,
    y: clampedTop,
    width: Math.max(0, Math.min(right, maxWidth) - clampedLeft),
    height: Math.max(0, Math.min(bottom, maxHeight) - clampedTop),
  };
}
