// PENGUIN: HTTP basics of the desktop server: security headers, static assets, the token and
// origin check, JSON bodies and replies, OAuth pages, host-call deadlines and run stream sinks.
// Route modules import from here, never from server.ts.
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { RequestError, record } from "./request.js";
import type { RunEventSink } from "./run-registry.js";

/** Headers of every response. `styleNonce` allows the <style> elements CodeMirror and xterm create. */
export function setSecurityHeaders(response: ServerResponse, styleNonce: string): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy",
    `default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${styleNonce}'; connect-src 'self'; img-src 'self' blob:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
}

/**
 * Serve one of the server's static files: `assets` maps a request path to its
 * file and content type. The file sits beside this module (source) or beside
 * the bundled server.mjs. index.html carries the style nonce in a meta tag.
 */
export async function serveAsset(request: IncomingMessage, response: ServerResponse, pathname: string,
  assets: ReadonlyMap<string, readonly string[]>, styleNonce: string): Promise<boolean> {
  const asset = assets.get(pathname);
  if (request.method === "GET" && asset) {
    const [file, type] = asset;
    const data = await readFile(new URL(file, import.meta.url));
    response.writeHead(200, { "Content-Type": type });
    response.end(file === "index.html"
      ? data.toString("utf8").replace("<head>", `<head>\n  <meta name="penguin-style-nonce" content="${styleNonce}">`) : data);
    return true;
  }
  return false;
}

/** Require the window's token, and the page's own origin for every method but GET. */
export function authorizeRequest(request: IncomingMessage, token: string, host: string): void {
  const key = request.headers["x-penguin-token"];
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) ||
      !timingSafeEqual(Buffer.from(key), Buffer.from(token))) {
    throw new RequestError(401, "Open Code Penguin using the address from the desktop launcher.");
  }
  if (request.method !== "GET" && request.headers.origin !== `http://${host}`) {
    throw new RequestError(403, "Invalid request origin.");
  }
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g,
  (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** `device`: show the code to enter and where, for a device sign-in. */
export function oauthPage(response: ServerResponse, status: number, message: string,
  device?: { userCode: string; verificationUri: string }): void {
  const steps = device ? `<p>Your code: <strong><code>${escapeHtml(device.userCode)}</code></strong></p>
<p><a href="${escapeHtml(device.verificationUri)}" rel="noreferrer">Continue to ${escapeHtml(new URL(device.verificationUri).host)}</a></p>` : "";
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Code Penguin authorization</title>
<style>body{font:15px/1.6 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#141d27;color:#d8e0e6}
main{max-width:34rem;padding:2rem;border:1px solid #2c3b47;border-radius:12px;background:#1a2530}h1{font-size:1.1rem;margin:0 0 .6rem}</style>
</head><body><main><h1>Code Penguin</h1><p>${escapeHtml(message)}</p>${steps}</main></body></html>`);
}

export async function bodyOf(request: IncomingMessage, limitKiB = 512) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new RequestError(415, "Use application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limitKiB * 1024) throw new RequestError(413, `Request exceeds ${limitKiB >= 1024 ? `${limitKiB / 1024} MiB` : `${limitKiB} KiB`}.`);
    chunks.push(chunk);
  }
  try {
    return record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new RequestError(400, "Expected a valid JSON object.");
  }
}

export function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

/** Server-side deadlines for host and runtime calls that can hang (desktop shell handlers, CLI probes). */
export const HOST_CALL_LIMITS = Object.freeze({ openExternalMs: 15_000, openFolderMs: 15_000, runtimeModelsMs: 45_000, providerTestMs: 45_000 });

/**
 * Reject with 504 `timeout` when `work` takes longer than `ms`, so a hanging
 * host call cannot keep a request, and the control waiting for it, open
 * indefinitely. The work itself is not cancelled; pass an AbortSignal to it
 * where it accepts one.
 */
export async function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RequestError(504, message, "timeout", { timeoutMs: ms })), ms);
    timer.unref?.();
  });
  try { return await Promise.race([work, deadline]); }
  finally { clearTimeout(timer); }
}

/** An HTTP response as a run stream sink. */
/**
 * Bytes a stream may hold unsent for a slow or stalled client. Past it the
 * stream is cut instead of buffering without bound; a run stream's client can
 * reattach from its last sequence number (GET /api/runs/:id/events?after=).
 */
export const STREAM_BUFFER_LIMIT = 16 * 1024 * 1024;

export function responseSink(response: ServerResponse): RunEventSink {
  return {
    write: (line) => {
      if (response.destroyed || response.writableEnded) return;
      if (response.writableLength + Buffer.byteLength(line) > STREAM_BUFFER_LIMIT) {
        response.destroy();
        // The run's log drops a sink whose write throws.
        throw new Error("The client is not reading its run stream.");
      }
      response.write(line);
    },
    end: () => { if (!response.destroyed && !response.writableEnded) response.end(); },
  };
}
