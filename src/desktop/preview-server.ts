// Managed, read-only static preview of workspace files for the workbench
// browser. One loopback HTTP server per desktop server, started on demand and
// stopped with it. It only serves regular files from the active workspace:
// no directory listings, no hidden paths, no writes, no proxying and no
// project commands. Contract: src/desktop/BROWSER_AGENT_CONTRACT.md.
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  normalizeRelativePath, openWorkspaceFile, resolveInside, workspaceRoot, WorkbenchError, type WorkbenchScope,
} from "./workbench.js";

export const PREVIEW_LIMITS = Object.freeze({
  /** Largest file the preview serves. */
  fileMaxBytes: 32 * 1024 * 1024,
  /** Longest accepted request target, in characters. */
  urlMaxLength: 8192,
  /** Concurrent connections; further ones are refused. */
  maxConnections: 64,
  maxRequests: 8,
  maxInFlightBytes: 64 * 1024 * 1024,
  chunkBytes: 64 * 1024,
});

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8", ".csv": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".bmp": "image/bmp",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".wasm": "application/wasm", ".pdf": "application/pdf",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm",
};

/**
 * Preview pages are workspace content and may run scripts. They keep the
 * documented network access of any page, but only over HTTPS: plain-HTTP
 * origins other than the preview itself, which include the desktop API, local
 * dev servers and link-local metadata services, are refused, and no other
 * page may frame a preview.
 */
export const PREVIEW_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "media-src 'self' data: blob: https:",
  "connect-src 'self' https: wss:",
  "worker-src 'self' blob:",
  "frame-src 'self' https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https:",
  "frame-ancestors 'none'",
].join("; ");

const BASE_HEADERS = Object.freeze({
  "Content-Security-Policy": PREVIEW_CSP,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  // Other origins cannot embed or read preview responses.
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
});

export interface PreviewStatus {
  running: boolean;
  /** http://127.0.0.1:<port>, while running. */
  origin?: string;
  /** Absolute workspace directory being served, while running. */
  workspace?: string;
}

export class PreviewError extends Error {
  constructor(readonly status: number, readonly code: "not_found" | "invalid_path" | "denied" | "too_large" | "stopped", message: string) {
    super(message);
  }
}

/**
 * The preview server. `urlFor` validates a workspace path and returns the URL
 * the browser should open; each workspace switch or restart rotates the
 * secret path prefix, so URLs from an earlier scope stop working.
 */
export class WorkspacePreview {
  private server: Server | undefined;
  private starting: Promise<void> | undefined;
  private active = 0;
  private reserved = 0;
  private port = 0;
  private token = "";
  private scope: WorkbenchScope | undefined;
  private root = "";

  status(): PreviewStatus {
    return this.server && this.scope
      ? { running: true, origin: this.origin(), workspace: this.root }
      : { running: false };
  }

  /** Serve `scope`, starting the server if needed. */
  async start(scope: WorkbenchScope): Promise<PreviewStatus> {
    const root = await workspaceRoot(scope);
    if (!this.scope || this.root !== root) this.token = randomBytes(18).toString("base64url");
    this.scope = scope;
    this.root = root;
    if (!this.server) {
      this.starting ??= this.listen().finally(() => { this.starting = undefined; });
      await this.starting;
    }
    return this.status();
  }

  /** Validate `relativePath` for `scope` and return its preview URL. */
  async urlFor(scope: WorkbenchScope, relativePath: string): Promise<string> {
    await this.start(scope);
    const relative = previewPath(relativePath, true);
    const target = await this.locate(relative, true);
    const encoded = target.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    // Folders keep their trailing slash so relative links in index.html resolve.
    return `${this.origin()}/${this.token}/${encoded}${encoded && target.endsWith("/") ? "/" : ""}`;
  }

  /** Stop serving. Open connections are closed. Safe to call repeatedly. */
  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined);
    const server = this.server;
    this.server = undefined;
    this.scope = undefined;
    this.root = "";
    this.token = "";
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private origin() { return `http://127.0.0.1:${this.port}`; }

  private async listen() {
    const server = createServer((request, response) => {
      if (this.active >= PREVIEW_LIMITS.maxRequests) return busy(response);
      this.active++;
      void this.handle(request, response).catch(() => {
        if (!response.headersSent) send(response, 500, "Preview failed.");
        else response.destroy();
      }).finally(() => { this.active--; });
    });
    server.maxConnections = PREVIEW_LIMITS.maxConnections;
    server.setTimeout(30_000, socket => socket.destroy());
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Cannot determine the preview address.");
    }
    this.port = address.port;
    this.server = server;
  }

  /**
   * Resolve a normalized relative path to a servable file path (relative).
   * Directories resolve to their index.html; nothing is ever listed.
   */
  private async locate(relative: string, explicit: boolean): Promise<string> {
    const scope = this.scope;
    if (!scope) throw new PreviewError(503, "stopped", "The preview server is not running.");
    let real: string;
    try { real = await resolveInside(this.root, relative, scope.isDenied); }
    catch (error) { throw previewError(error, relative); }
    const info = await fs.stat(real).catch(() => undefined);
    if (!info) throw new PreviewError(404, "not_found", `${relative || "The workspace"} does not exist.`);
    if (info.isDirectory()) {
      const index = relative ? `${relative}/index.html` : "index.html";
      try { real = await resolveInside(this.root, index, scope.isDenied); }
      catch (error) {
        throw explicit ? new PreviewError(404, "not_found", `${relative || "The workspace root"} is a folder without index.html. ` +
          "Folders are never listed; open a file.") : previewError(error, index);
      }
      if (!(await fs.stat(real).catch(() => undefined))?.isFile()) {
        throw new PreviewError(404, "not_found", `${relative || "The workspace root"} has no index.html.`);
      }
      return explicit ? `${relative ? `${relative}/` : ""}` : index;
    }
    if (!info.isFile()) throw new PreviewError(404, "not_found", `${relative} is not a regular file.`);
    if (info.size > PREVIEW_LIMITS.fileMaxBytes) throw new PreviewError(413, "too_large", `${relative} is too large to preview.`);
    return relative;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const scope = this.scope;
    if (!scope || !this.server) return send(response, 503, "Preview stopped.");
    // DNS rebinding: only the exact loopback host is served.
    if (request.headers.host !== `127.0.0.1:${this.port}`) return send(response, 421, "Wrong host.");
    if (request.method !== "GET" && request.method !== "HEAD") {
      return send(response, 405, "Method not allowed.", { Allow: "GET, HEAD" });
    }
    const target = request.url ?? "";
    if (!target.startsWith("/") || target.length > PREVIEW_LIMITS.urlMaxLength) return send(response, 400, "Bad request.");
    const pathname = target.split(/[?#]/, 1)[0];
    const slash = pathname.indexOf("/", 1);
    const token = slash < 0 ? pathname.slice(1) : pathname.slice(1, slash);
    if (!sameToken(token, this.token)) return send(response, 404, "Not found.");
    if (slash < 0) return send(response, 308, "", { Location: `/${this.token}/` });
    const rest = pathname.slice(slash + 1);
    let relative: string;
    try {
      const segments = rest.split("/").map((segment) => decodeURIComponent(segment));
      relative = previewPath(segments.join("/"), true);
      if (segments.some((segment) => segment.includes("/") || segment.includes("\\"))) throw new PreviewError(400, "invalid_path", "");
    } catch { return send(response, 404, "Not found."); }
    let file: string;
    try { file = await this.locate(relative, false); }
    catch (error) { return send(response, error instanceof PreviewError && error.status === 413 ? 413 : 404, "Not found."); }
    if (this.scope !== scope || token !== this.token) return send(response, 404, "Not found.");
    // A folder requested without a trailing slash: redirect so relative links resolve.
    if (file !== relative && rest && !rest.endsWith("/")) {
      return send(response, 308, "", { Location: `/${this.token}/${rest}/` });
    }
    if (response.destroyed) return;
    let opened;
    try { opened = await openWorkspaceFile(scope, file, PREVIEW_LIMITS.fileMaxBytes); }
    catch (error) { return send(response, error instanceof WorkbenchError && error.status === 413 ? 413 : 404, "Not found."); }
    const { handle, info, real, root } = opened;
    let reservation = 0;
    try {
      if (response.destroyed) return;
      if (scope !== this.scope || root !== this.root || token !== this.token ||
          path.relative(root, real).split(path.sep).some(part => part.startsWith("."))) {
        return send(response, 404, "Not found.");
      }
      const bytes = request.method === "HEAD" ? 0 : info.size;
      if (this.reserved + bytes > PREVIEW_LIMITS.maxInFlightBytes) return busy(response);
      reservation = bytes;
      this.reserved += bytes;
      response.writeHead(200, {
        ...BASE_HEADERS,
        "Content-Type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "Content-Length": info.size,
      });
      if (!bytes) { response.end(); return; }
      // Fixed end bounds growth. A truncated source must close the connection
      // rather than leave a keep-alive client waiting for missing bytes.
      const source = handle.createReadStream({ autoClose: false, end: bytes - 1, highWaterMark: PREVIEW_LIMITS.chunkBytes });
      source.once("end", () => { if (source.bytesRead !== bytes) response.destroy(); });
      await pipeline(source, response);
    } finally {
      this.reserved -= reservation;
      await handle.close();
    }
  }
}

/**
 * Normalize a preview path. Hidden segments (.git, .env, …) are refused in
 * addition to the workspace deny list.
 */
function previewPath(input: string, allowEmpty = false): string {
  let relative: string;
  try { relative = normalizeRelativePath(input.replace(/\/+$/, ""), !allowEmpty); }
  catch (error) { throw previewError(error, input); }
  if (relative.split("/").some((part) => part.startsWith("."))) {
    throw new PreviewError(403, "denied", "Hidden files and folders are not served by the preview.");
  }
  return relative;
}

function previewError(error: unknown, relative: string): PreviewError {
  if (error instanceof PreviewError) return error;
  if (error instanceof WorkbenchError) {
    if (error.code === "not_found") return new PreviewError(404, "not_found", `${relative || "The path"} does not exist.`);
    if (error.code === "invalid_path") return new PreviewError(400, "invalid_path", error.message);
    return new PreviewError(403, "denied", error.code === "outside_workspace" ? "The path resolves outside the workspace."
      : "This path is protected and cannot be previewed.");
  }
  return new PreviewError(404, "not_found", `${relative || "The path"} cannot be previewed.`);
}

function sameToken(candidate: string, token: string) {
  if (!token || Buffer.byteLength(candidate) !== Buffer.byteLength(token)) return false;
  return timingSafeEqual(Buffer.from(candidate), Buffer.from(token));
}

function send(response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) {
  response.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...headers });
  response.end(body);
}

function busy(response: ServerResponse) {
  send(response, 503, "Preview busy. Retry shortly.", { Connection: "close", "Retry-After": "1" });
}
