// Real web sources returned by tool results: MCP search/resource results,
// pages the workbench browser loaded, and pages Codex opened. Sources are only
// read from structured result fields; nothing is inferred from prose or from
// the model's own text. Contract: src/desktop/ACTIVITY_CONTRACT.md.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { isLoopbackHostname } from "../util/loopback.js";
import { redactSecretsInString } from "../sessions/index.js";

export const TOOL_SOURCE_LIMITS = Object.freeze({
  perCall: 20,
  url: 2048,
  title: 200,
  /** JSON text larger than this is not parsed for sources. */
  jsonText: 512 * 1024,
  /** Values visited while scanning one structured result. */
  scanNodes: 2000,
  scanDepth: 6,
});

export type ToolSourceKind = "search_result" | "page" | "resource";
export type ToolSourceOrigin = "mcp" | "browser" | "codex";

export interface ToolSource {
  /** Stable for a URL, so live events and reloaded history agree. */
  id: string;
  url: string;
  host: string;
  title?: string;
  kind: ToolSourceKind;
  origin: ToolSourceOrigin;
  /** MCP server name, when origin is "mcp". */
  server?: string;
}

// Query parameters that commonly carry credentials or one-time codes.
const SENSITIVE_PARAM = /token|secret|passw|pwd|signature|credential|session|auth|api[-_]?key|^key$|^sig$|^code$|^sid$|^jwt$/i;
const PRIVATE_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/i;
// Control, zero-width and bidirectional formatting characters.
const UNSAFE_CHARS = "\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff";
const UNSAFE_TEXT = new RegExp(`[${UNSAFE_CHARS}]`, "g");
const HAS_UNSAFE = new RegExp(`[${UNSAFE_CHARS}\\s]`);

function privateIpv4(host: string) {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

function privateHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || isLoopbackHostname(host)) return true;
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  const ip = isIP(bare);
  if (ip === 4) return privateIpv4(bare);
  if (ip === 6) {
    // Loopback, unspecified, unique-local, link-local and IPv4-mapped addresses.
    if (bare === "::" || bare === "::1" || /^f[cd]/i.test(bare) || /^fe[89ab]/i.test(bare)) return true;
    const mapped = /^::ffff:(.+)$/i.exec(bare);
    return Boolean(mapped);
  }
  // Single-label names (intranet hosts) and private suffixes.
  return !host.includes(".") || PRIVATE_SUFFIX.test(host);
}

/**
 * A public http(s) URL with credentials and sensitive query parameters
 * removed, or undefined. Local, private-network and non-web URLs are refused.
 */
export function safeSourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > TOOL_SOURCE_LIMITS.url || HAS_UNSAFE.test(text)) return undefined;
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (privateHost(url.hostname)) return undefined;
  for (const name of [...url.searchParams.keys()]) {
    if (SENSITIVE_PARAM.test(name)) url.searchParams.delete(name);
  }
  url.hash = "";
  const href = url.href;
  return href.length <= TOOL_SOURCE_LIMITS.url ? href : undefined;
}

/**
 * A URL as typed into a tool, for display only: credentials and sensitive
 * query values are replaced with [redacted]. Not a validation; text that does
 * not parse as a URL is only secret-redacted.
 */
export function redactUrlForDisplay(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return redactSecretsInString(value); }
  if (url.username || url.password) {
    url.username = "redacted";
    url.password = "";
  }
  for (const name of [...url.searchParams.keys()]) {
    if (SENSITIVE_PARAM.test(name)) url.searchParams.set(name, "[redacted]");
  }
  return redactSecretsInString(url.href);
}

/** Plain, single-line, bounded title text; undefined when nothing remains. */
export function safeSourceTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = redactSecretsInString(value.replace(UNSAFE_TEXT, " ").replace(/\s+/g, " ").trim());
  if (!text) return undefined;
  return text.length > TOOL_SOURCE_LIMITS.title ? text.slice(0, TOOL_SOURCE_LIMITS.title - 1) + "…" : text;
}

export function sourceId(url: string): string {
  return "src_" + createHash("sha256").update(url).digest("hex").slice(0, 16);
}

/** Builds one validated source, or undefined when the URL is not a public web URL. */
export function makeSource(input: { url: unknown; title?: unknown; kind: ToolSourceKind; origin: ToolSourceOrigin;
  server?: string }): ToolSource | undefined {
  const url = safeSourceUrl(input.url);
  if (!url) return undefined;
  const title = safeSourceTitle(input.title);
  const server = input.origin === "mcp" ? safeSourceTitle(input.server)?.slice(0, 80) : undefined;
  return { id: sourceId(url), url, host: new URL(url).hostname, ...(title ? { title } : {}), kind: input.kind,
    origin: input.origin, ...(server ? { server } : {}) };
}

/** Deduplicates by URL (keeping the first title seen) and applies the per-call cap. */
export function uniqueSources(sources: Array<ToolSource | undefined>, limit: number = TOOL_SOURCE_LIMITS.perCall): ToolSource[] {
  const seen = new Map<string, ToolSource>();
  for (const source of sources) {
    if (!source) continue;
    const existing = seen.get(source.url);
    if (existing) {
      if (!existing.title && source.title) existing.title = source.title;
      continue;
    }
    if (seen.size >= limit) break;
    seen.set(source.url, { ...source });
  }
  return [...seen.values()];
}

/** Revalidates sources read back from storage; anything that no longer passes is dropped. */
export function revalidateSources(value: unknown): ToolSource[] {
  if (!Array.isArray(value)) return [];
  return uniqueSources(value.slice(0, TOOL_SOURCE_LIMITS.perCall).map((item) => {
    if (!item || typeof item !== "object") return undefined;
    const source = item as Record<string, unknown>;
    const kind = ["search_result", "page", "resource"].includes(source.kind as string) ? source.kind as ToolSourceKind : undefined;
    const origin = ["mcp", "browser", "codex"].includes(source.origin as string) ? source.origin as ToolSourceOrigin : undefined;
    if (!kind || !origin) return undefined;
    return makeSource({ url: source.url, title: source.title, kind, origin,
      server: typeof source.server === "string" ? source.server : undefined });
  }));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const URL_KEYS = ["html_url", "url", "link", "href"] as const;
const TITLE_KEYS = ["title", "name"] as const;

/**
 * Result entries in structured data: objects that carry both a URL field and a
 * title or name. Bounded by depth and visited values.
 */
function structuredEntries(value: unknown): Array<{ url: unknown; title: unknown }> {
  const found: Array<{ url: unknown; title: unknown }> = [];
  let visited = 0;
  const visit = (node: unknown, depth: number) => {
    if (found.length >= TOOL_SOURCE_LIMITS.perCall * 2 || ++visited > TOOL_SOURCE_LIMITS.scanNodes || depth > TOOL_SOURCE_LIMITS.scanDepth) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const item = record(node);
    if (!item) return;
    const urlKey = URL_KEYS.find((key) => typeof item[key] === "string");
    const titleKey = TITLE_KEYS.find((key) => typeof item[key] === "string");
    if (urlKey && titleKey) found.push({ url: item[urlKey], title: item[titleKey] });
    for (const [key, child] of Object.entries(item)) {
      if (child && typeof child === "object" && !(URL_KEYS as readonly string[]).includes(key)) visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return found;
}

/** "Title: …" / "URL: …" result lists, as some search servers return them. Only labeled URL lines count. */
function labeledEntries(text: string): Array<{ url: unknown; title: unknown }> {
  const found: Array<{ url: unknown; title: unknown }> = [];
  let title: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const titleMatch = /^\s*title:\s*(.+)$/i.exec(line);
    if (titleMatch) { title = titleMatch[1]; continue; }
    const urlMatch = /^\s*url:\s*(\S+)\s*$/i.exec(line);
    if (urlMatch) {
      found.push({ url: urlMatch[1], title });
      title = undefined;
      if (found.length >= TOOL_SOURCE_LIMITS.perCall * 2) break;
    } else if (!line.trim()) title = undefined;
  }
  return found;
}

function textEntries(text: string): Array<{ url: unknown; title: unknown }> {
  const trimmed = text.trim();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length <= TOOL_SOURCE_LIMITS.jsonText) {
    try { return structuredEntries(JSON.parse(trimmed)); } catch { /* not JSON; try the labeled format */ }
  }
  return labeledEntries(text);
}

/**
 * Sources in an MCP tools/call result: resource links and embedded resources
 * with web URLs, structured result lists, and JSON or labeled text result lists.
 * Error results have none.
 */
export function mcpResultSources(result: unknown, server?: string): ToolSource[] {
  let value = result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return []; }
  }
  const data = record(value);
  if (!data || data.isError === true || typeof data.error === "string") return [];
  const sources: Array<ToolSource | undefined> = [];
  const blocks = Array.isArray(data.content) ? data.content : [];
  for (const raw of blocks.slice(0, 200)) {
    const block = record(raw);
    if (!block) continue;
    if (block.type === "resource_link") {
      sources.push(makeSource({ url: block.uri, title: block.title ?? block.name, kind: "resource", origin: "mcp", server }));
    } else if (block.type === "resource") {
      const resource = record(block.resource);
      if (resource) sources.push(makeSource({ url: resource.uri, title: resource.title ?? resource.name, kind: "resource", origin: "mcp", server }));
    } else if (block.type === "text" && typeof block.text === "string") {
      for (const entry of textEntries(block.text)) {
        sources.push(makeSource({ ...entry, kind: "search_result", origin: "mcp", server }));
      }
    }
  }
  const structured = data.structuredContent ?? data.structured_content;
  if (structured) {
    for (const entry of structuredEntries(structured)) sources.push(makeSource({ ...entry, kind: "search_result", origin: "mcp", server }));
  }
  return uniqueSources(sources);
}

/** The page a successful browserNavigate loaded; local previews and dev servers are not sources. */
export function browserResultSources(name: string, result: unknown): ToolSource[] {
  if (name !== "browserNavigate") return [];
  let value = result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return []; }
  }
  const data = record(value);
  const navigation = record(data?.navigation);
  if (!data || data.ok !== true || navigation?.outcome !== "loaded") return [];
  const state = record(data.state);
  return uniqueSources([makeSource({ url: navigation.url, title: state?.title, kind: "page", origin: "browser" })]);
}
