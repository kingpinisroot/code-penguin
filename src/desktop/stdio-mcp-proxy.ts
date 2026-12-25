// Loopback proxy that lets external ACP runtimes (Antigravity, OpenCode), which
// only load HTTP MCP servers, use a desktop stdio MCP server the user shared
// with them. Each shared server gets one slot per run: an opaque slot ID in the
// path and a bearer token bound to that slot. The child process starts on the
// first tools/list or tools/call, inside the run's sandbox, and stops when the
// run ends. Contract: src/desktop/MCP_GLOBAL_CONTRACT.md ("Local servers in
// external runtimes").
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createMcpClient, McpProtocolError, type McpClient, type McpClientOptions, type McpToolResult } from "../mcp/client.js";
import type { McpServerDef } from "../mcp/index.js";
import { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { redactSecretsInString } from "../sessions/index.js";
import { VERSION } from "../version.js";

export const STDIO_MCP_PROXY_PREFIX = "/api/mcp/proxy/";
export const MAX_PROXIED_STDIO_PER_RUN = 16;
export const MAX_INFLIGHT_CALLS_PER_PROXY = 16;
export const STDIO_MCP_PROXY_BODY_BYTES = 1024 * 1024;

const SLOT_ID = /^[a-f0-9]{32}$/;
const BEARER = /^Bearer ([a-f0-9]{64})$/;
const TOOL_NAME_LIMIT = 256;

export type McpClientFactory = (server: McpServerDef, options: McpClientOptions) => Promise<McpClient>;

export interface StdioMcpProxyOptions {
  /** The server name the runtime sees. */
  name: string;
  server: McpServerDef;
  /** The run's sandbox; the child process runs inside it. */
  sandbox: SandboxManager;
  /** Base environment, sanitized by the sandbox (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Values redacted from results, for example the server's unlocked credential. */
  secrets?: readonly string[];
  /** The run's stop signal: aborting it revokes the slot. */
  signal?: AbortSignal;
  /** Test hook (default createMcpClient). */
  clientFactory?: McpClientFactory;
}

export interface StdioMcpProxyRegistration {
  slotId: string;
  token: string;
  /** Path on the desktop server, `${STDIO_MCP_PROXY_PREFIX}${slotId}`. */
  path: string;
  name: string;
  /** Remove the slot and stop its server. Idempotent. */
  revoke(): Promise<void>;
}

/** One proxied server for one run. */
export interface StdioMcpProxySlot {
  readonly slotId: string;
  readonly name: string;
  readonly inflight: number;
  /** Connect on first use; concurrent callers share one connection attempt. */
  connect(): Promise<McpClient>;
  /** Drop a failed connection so the next request starts the server again. */
  invalidate(client: McpClient): Promise<void>;
  scrub(text: string): string;
  scrubValue<T>(value: T): T;
  acquire(): "ok" | "revoked" | "busy";
  releaseCall(): void;
}

interface Entry extends StdioMcpProxySlot {
  tokenHash: Buffer;
  token: Buffer;
  revoke(): Promise<void>;
}

function scrubberFor(secrets: readonly string[]) {
  const sorted = [...new Set(secrets.filter((item) => typeof item === "string" && item.length >= 4))].sort((a, b) => b.length - a.length);
  const literal = (text: string) => sorted.reduce((current, secret) => current.replaceAll(secret, "[redacted]"), text);
  const scrub = (text: string) => redactSecretsInString(literal(text));
  const scrubValue = <T>(value: T, depth = 0): T => {
    if (typeof value === "string") return scrub(value) as T;
    if (!value || typeof value !== "object") return value;
    if (depth > 32) return "[truncated]" as T;
    if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1)) as T;
    const record = value as Record<string, unknown>;
    const binaryBlock = record.type === "image" || record.type === "audio";
    // Binary content blocks (images, audio) only lose exact secret values;
    // pattern redaction could corrupt base64. All other keys and values scrub.
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [
      scrub(key),
      binaryBlock && key === "data" && typeof item === "string" ? literal(item) : scrubValue(item, depth + 1),
    ])) as T;
  };
  return { scrub, scrubValue, literal };
}

/**
 * Live proxy slots. A token authenticates only the slot it was issued for, is
 * stored as a SHA-256 hash plus the raw bytes for a constant-time compare, and
 * stops working the moment its slot is revoked.
 */
export class StdioMcpProxyRegistry {
  private readonly entries = new Map<string, Entry>();
  private closed = false;

  register(options: StdioMcpProxyOptions): StdioMcpProxyRegistration {
    if (this.closed) throw new Error("The MCP proxy is closed.");
    const { name, server, sandbox } = options;
    if (typeof name !== "string" || !name || isReservedOrchestratorName(name)) throw new Error("This MCP server name is reserved.");
    if (server.transport !== "stdio" || !server.command?.trim()) throw new Error(`MCP server ${name} is not a local (stdio) server.`);
    if (!sandbox.permitsExternalMcp()) throw new Error("MCP is disabled by the sandbox policy.");
    const slotId = randomBytes(16).toString("hex");
    const token = randomBytes(32).toString("hex");
    const controller = new AbortController();
    const factory = options.clientFactory ?? createMcpClient;
    const env = sandbox.sanitizeEnv(options.env ?? process.env);
    const definition: McpServerDef = { ...server, name, authToken: undefined };
    const envSecrets = definition.authEnv && definition.env?.[definition.authEnv] ? [definition.env[definition.authEnv]] : [];
    const { scrub, scrubValue } = scrubberFor([...(options.secrets ?? []), ...envSecrets, token, `Bearer ${token}`]);
    let client: McpClient | undefined;
    let connecting: Promise<McpClient> | undefined;
    let inflight = 0;
    let revoked = false;
    let revoking: Promise<void> | undefined;
    const signal = options.signal;
    const registry = this;
    const onAbort = () => { void entry.revoke(); };
    const entry: Entry = {
      slotId, name,
      tokenHash: createHash("sha256").update(token).digest(),
      token: Buffer.from(token),
      get inflight() { return inflight; },
      connect() {
        if (revoked) return Promise.reject(new Error("This MCP proxy was closed."));
        if (client?.connected) return Promise.resolve(client);
        connecting ??= (async () => {
          const created = await factory(definition, { env, sandbox, signal: controller.signal });
          if (revoked) {
            await created.disconnect().catch(() => undefined);
            throw new Error("This MCP proxy was closed.");
          }
          client = created;
          return created;
        })().finally(() => { connecting = undefined; });
        return connecting;
      },
      async invalidate(failed) {
        if (client === failed) client = undefined;
        await failed.disconnect().catch(() => undefined);
      },
      scrub, scrubValue,
      acquire() {
        if (revoked) return "revoked";
        if (inflight >= MAX_INFLIGHT_CALLS_PER_PROXY) return "busy";
        inflight += 1;
        return "ok";
      },
      releaseCall() { inflight = Math.max(0, inflight - 1); },
      revoke() {
        if (revoking) return revoking;
        revoked = true;
        registry.entries.delete(slotId);
        signal?.removeEventListener("abort", onAbort);
        controller.abort();
        revoking = (async () => {
          const pending = connecting;
          const current = client;
          client = undefined;
          await current?.disconnect().catch(() => undefined);
          const late = await pending?.catch(() => undefined);
          if (late && late !== current) await late.disconnect().catch(() => undefined);
        })();
        return revoking;
      },
    };
    this.entries.set(slotId, entry);
    if (signal?.aborted) void entry.revoke();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return { slotId, token, path: `${STDIO_MCP_PROXY_PREFIX}${slotId}`, name, revoke: () => entry.revoke() };
  }

  /** The slot for `slotId` when `authorization` carries that slot's token. */
  lookup(slotId: string, authorization: unknown): StdioMcpProxySlot | undefined {
    if (typeof slotId !== "string" || !SLOT_ID.test(slotId) || typeof authorization !== "string") return undefined;
    const match = BEARER.exec(authorization.trim());
    const entry = this.entries.get(slotId);
    if (!match || !entry) return undefined;
    const given = Buffer.from(match[1]);
    const hash = createHash("sha256").update(match[1]).digest();
    return timingSafeEqual(entry.tokenHash, hash) && entry.token.length === given.length && timingSafeEqual(entry.token, given)
      ? entry : undefined;
  }

  get size() { return this.entries.size; }

  /** Revoke every slot and stop every server; later registrations fail. */
  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.entries.values()].map((entry) => entry.revoke()));
  }
}

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (response.headersSent || response.destroyed) return;
  const data = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers });
  response.end(data);
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: typeof id === "string" || typeof id === "number" ? id : null, error: { code, message } };
}

async function readBody(request: IncomingMessage, limit: number): Promise<string | undefined> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return undefined;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer;
    size += buffer.length;
    if (size > limit) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A transport failure (no JSON-RPC error code): the connection is not reusable. */
function transportFailure(error: unknown, client: McpClient): boolean {
  return !client.connected || !(error instanceof McpProtocolError) || error.code === undefined;
}

/**
 * Streamable HTTP MCP (JSON responses only) for one proxied stdio server. The
 * caller has already checked the Host header. Requests carrying an Origin
 * header are refused: the runtimes' MCP clients never send one, browsers do.
 */
export async function handleStdioMcpProxyRequest(request: IncomingMessage, response: ServerResponse,
  registry: StdioMcpProxyRegistry, slotId: string): Promise<void> {
  if (request.method !== "POST") {
    sendJson(response, 405, rpcError(null, -32000, "Method not allowed."), { Allow: "POST" });
    return;
  }
  if (request.headers.origin !== undefined) {
    sendJson(response, 403, rpcError(null, -32000, "Browser requests are not accepted."));
    return;
  }
  const slot = registry.lookup(slotId, request.headers.authorization);
  if (!slot) {
    sendJson(response, 401, rpcError(null, -32000, "Unauthorized."));
    return;
  }
  const rawType = request.headers["content-type"];
  const mediaType = typeof rawType === "string" ? rawType.split(";", 1)[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    sendJson(response, 415, rpcError(null, -32000, "Send application/json."));
    return;
  }
  let body: string | undefined;
  try { body = await readBody(request, STDIO_MCP_PROXY_BODY_BYTES); }
  catch {
    if (!response.destroyed && !response.headersSent) sendJson(response, 400, rpcError(null, -32700, "Request body read failed."));
    return;
  }
  if (body === undefined) {
    sendJson(response, 413, rpcError(null, -32000, "Request too large."), { Connection: "close" });
    request.resume();
    return;
  }
  let message: unknown;
  try { message = JSON.parse(body); }
  catch {
    sendJson(response, 400, rpcError(null, -32700, "Parse error."));
    return;
  }
  if (Array.isArray(message)) {
    sendJson(response, 400, rpcError(null, -32600, "Batch requests are not supported."));
    return;
  }
  if (!plain(message) || message.jsonrpc !== "2.0") {
    sendJson(response, 400, rpcError(null, -32600, "Invalid request."));
    return;
  }
  const { id, method } = message;
  if (typeof method !== "string" || id === undefined || id === null) {
    // Notifications and responses to server requests (none are ever sent) need no answer.
    response.writeHead(202).end();
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") {
    sendJson(response, 400, rpcError(null, -32600, "Invalid request ID."));
    return;
  }
  const params = plain(message.params) ? message.params : {};
  const reply = (result: unknown) => sendJson(response, 200, { jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string) => sendJson(response, 200, rpcError(id, code, slot.scrub(text)));
  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion)
      ? params.protocolVersion : "2025-06-18";
    reply({ protocolVersion: requested, capabilities: { tools: { listChanged: false } },
      serverInfo: { name: slot.name, version: VERSION } });
  } else if (method === "ping") reply({});
  else if (method === "tools/list") {
    let client: McpClient | undefined;
    try {
      client = await slot.connect();
      const tools = await client.listTools();
      reply({ tools: tools.map((tool) => ({ name: slot.scrub(tool.name), description: slot.scrub(tool.description ?? ""),
        inputSchema: slot.scrubValue(tool.inputSchema) })) });
    } catch (error) {
      if (client && transportFailure(error, client)) await slot.invalidate(client);
      fail(-32603, `MCP server ${slot.name} is unavailable: ${errorText(error)}`);
    }
  } else if (method === "tools/call") {
    const name = params.name;
    if (typeof name !== "string" || !name.length || name.length > TOOL_NAME_LIMIT) {
      fail(-32602, "Choose a tool by name.");
      return;
    }
    if (params.arguments !== undefined && !plain(params.arguments)) {
      reply({ content: [{ type: "text", text: "Tool arguments must be an object." }], isError: true });
      return;
    }
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const acquired = slot.acquire();
    if (acquired === "revoked") {
      reply({ content: [{ type: "text", text: "This MCP proxy was closed." }], isError: true });
      return;
    }
    if (acquired === "busy") {
      reply({ content: [{ type: "text", text: `Too many calls to MCP server ${slot.name} are running. Wait for one to finish.` }],
        isError: true });
      return;
    }
    let client: McpClient | undefined;
    // A runtime that stops waiting closes the connection. Without this its call would hold the slot up to the server's limit.
    const gone = new AbortController();
    response.once("close", () => { if (!response.writableFinished) gone.abort(); });
    try {
      client = await slot.connect();
      const result: McpToolResult = await client.callTool(name, args, gone.signal);
      reply(slot.scrubValue({ content: Array.isArray(result.content) ? result.content : [],
        ...(result.isError ? { isError: true } : {}),
        ...(plain(result.structuredContent) ? { structuredContent: result.structuredContent } : {}) }));
    } catch (error) {
      // A call may have taken effect: never replay it. A broken connection is
      // dropped so the next call starts the server again.
      if (client && transportFailure(error, client)) await slot.invalidate(client);
      reply({ content: [{ type: "text", text: slot.scrub(errorText(error)) }], isError: true });
    } finally {
      slot.releaseCall();
    }
  } else fail(-32601, "Method not found.");
}
