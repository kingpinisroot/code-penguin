// PENGUIN: dependency-free MCP client for stdio and Streamable HTTP servers.
// Protocol: JSON-RPC 2.0, MCP 2024-11-05. Stdio uses one JSON object per line.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerDef } from "./index.js";
import type { ToolSpec } from "../tools/types.js";

const MAX_MCP_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MCP_HTTP_BODY_BYTES = 8 * 1024 * 1024;
const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface McpClient {
  readonly serverName: string;
  connected: boolean;
  initialize(): Promise<void>;
  listTools(): Promise<ToolSpec[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
  disconnect(): Promise<void>;
}

export interface McpClientOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  clientVersion?: string;
}

export class McpProtocolError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpProtocolError";
  }
}

type RpcId = number | string;
interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}
interface RpcEnvelope {
  jsonrpc?: string;
  id?: RpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

abstract class BaseMcpClient implements McpClient {
  connected = false;
  protected nextId = 1;
  protected pending = new Map<RpcId, Pending>();
  protected tools: ToolSpec[] = [];
  protected initialized = false;
  protected readonly timeoutMs: number;
  protected readonly clientVersion: string;

  constructor(
    readonly serverName: string,
    protected readonly options: McpClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.clientVersion = options.clientVersion ?? "0.1.0";
  }

  protected abstract sendRequest(method: string, params: unknown): Promise<unknown>;
  protected abstract sendNotification(method: string, params?: unknown): Promise<void>;
  protected abstract closeTransport(): Promise<void>;

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const result = await this.sendRequest("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "code-penguin", version: this.clientVersion },
    });
    const info = asRecord(result);
    if (!info || typeof info.protocolVersion !== "string") {
      throw new McpProtocolError(`MCP server "${this.serverName}" returned an invalid initialize result`);
    }
    await this.sendNotification("notifications/initialized");
    this.connected = true;
    this.initialized = true;
    this.tools = await this.fetchTools();
  }

  async listTools(): Promise<ToolSpec[]> {
    this.requireConnected();
    return this.tools.map((tool) => ({ ...tool }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    this.requireConnected();
    if (!Object.prototype.hasOwnProperty.call(toToolMap(this.tools), name)) {
      throw new McpProtocolError(`Unknown MCP tool "${name}" on server "${this.serverName}"`);
    }
    const raw = await this.sendRequest("tools/call", { name, arguments: args });
    return normalizeToolResult(raw, this.serverName);
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.initialized = false;
    this.rejectAll(new McpProtocolError(`MCP server "${this.serverName}" disconnected`));
    await this.closeTransport();
  }

  protected handleMessage(message: unknown): void {
    const envelope = asRecord(message) as RpcEnvelope | undefined;
    if (!envelope) return;
    if (envelope.id === undefined) return; // server notification or malformed; ignore
    const pending = this.pending.get(envelope.id);
    if (!pending) return;
    this.pending.delete(envelope.id);
    clearTimeout(pending.timer);
    if (envelope.error) {
      pending.reject(
        new McpProtocolError(
          `MCP error from "${this.serverName}": ${envelope.error.message ?? "unknown error"}`,
          envelope.error.code,
          envelope.error.data,
        ),
      );
      return;
    }
    pending.resolve(envelope.result);
  }

  protected trackRequest(id: RpcId): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpProtocolError(`MCP request timed out after ${this.timeoutMs}ms (${this.serverName})`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  protected rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private async fetchTools(): Promise<ToolSpec[]> {
    const result = asRecord(await this.sendRequest("tools/list", {}));
    if (!result || !Array.isArray(result.tools)) {
      throw new McpProtocolError(`MCP server "${this.serverName}" returned an invalid tools/list result`);
    }
    const tools: ToolSpec[] = [];
    for (const raw of result.tools) {
      const tool = asRecord(raw);
      if (!tool || typeof tool.name !== "string" || tool.name.length === 0) continue;
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} },
      });
    }
    return tools;
  }

  protected requireConnected(): void {
    if (!this.connected) throw new McpProtocolError(`MCP client "${this.serverName}" is not connected`);
  }
}

export class StdioMcpClient extends BaseMcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private exited = false;

  constructor(server: McpServerDef, options: McpClientOptions = {}) {
    super(server.name, options);
    if (!server.command) throw new McpProtocolError(`MCP stdio server "${server.name}" requires a command`);
    const child = spawn(server.command, server.args ?? [], {
      cwd: server.cwd,
      env: { ...(options.env ?? process.env), ...(server.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.consumeStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuffer = (this.stderrBuffer + chunk.toString("utf8")).slice(-8_000);
    });
    child.on("error", (error) => {
      this.connected = false;
      this.rejectAll(new McpProtocolError(`MCP server "${server.name}" failed: ${error.message}`));
    });
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.connected = false;
      const detail = this.stderrBuffer.trim() ? `: ${this.stderrBuffer.trim().slice(-1_000)}` : "";
      this.rejectAll(
        new McpProtocolError(
          `MCP server "${server.name}" exited (${signal ?? code ?? "unknown"})${detail}`,
        ),
      );
    });
  }

  protected sendRequest(method: string, params: unknown): Promise<unknown> {
    const child = this.requireChild();
    const id = this.nextId++;
    const promise = this.trackRequest(id);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return promise;
  }

  protected async sendNotification(method: string, params?: unknown): Promise<void> {
    const child = this.requireChild();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  protected async closeTransport(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child || this.exited) return;
    child.stdin.end();
    this.signal(child, "SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
    if (!this.exited) this.signal(child, "SIGKILL");
  }

  private signal(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
    if (!child?.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    }
  }

  private requireChild(): ChildProcessWithoutNullStreams {
    if (!this.child || this.exited) throw new McpProtocolError(`MCP server "${this.serverName}" is not running`);
    return this.child;
  }

  private consumeStdout(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString("utf8");
    if (this.stdoutBuffer.length > MAX_MCP_FRAME_BYTES) {
      const error = new McpProtocolError(
        `MCP server "${this.serverName}" exceeded the ${MAX_MCP_FRAME_BYTES}-byte frame limit`,
      );
      this.connected = false;
      this.rejectAll(error);
      if (this.child) this.signal(this.child, "SIGKILL");
      this.stdoutBuffer = "";
      return;
    }
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        this.handleMessage(JSON.parse(line));
      } catch {
        // Servers may print logs to stdout. Non-JSON lines are diagnostics, not protocol.
        this.stderrBuffer = (this.stderrBuffer + `[stdout] ${line}\n`).slice(-8_000);
      }
    }
  }
}

export class HttpMcpClient extends BaseMcpClient {
  private sessionId?: string;

  constructor(
    private readonly server: McpServerDef,
    options: McpClientOptions = {},
  ) {
    super(server.name, options);
    if (!server.url) throw new McpProtocolError(`MCP HTTP server "${server.name}" requires a url`);
  }

  protected async sendRequest(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params });
    const envelope = response as RpcEnvelope;
    if (envelope.error) {
      throw new McpProtocolError(
        `MCP error from "${this.serverName}": ${envelope.error.message ?? "unknown error"}`,
        envelope.error.code,
        envelope.error.data,
      );
    }
    return envelope.result;
  }

  protected async sendNotification(method: string, params?: unknown): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params });
  }

  protected async closeTransport(): Promise<void> {
    // Stateless HTTP transport has nothing to close.
  }

  private async post(payload: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.server.headers ?? {}),
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const response = await fetch(this.server.url as string, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) this.sessionId = nextSession;
    if (!response.ok) {
      throw new McpProtocolError(`MCP HTTP server "${this.serverName}" returned ${response.status}`);
    }
    const text = await readBoundedHttpBody(response, this.serverName);
    // A notification may legitimately return 202/204 with an empty body.
    if (text.trim() === "") return undefined;
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      const data = text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      if (data.length === 0) return undefined;
      return JSON.parse(data[data.length - 1]);
    }
    return JSON.parse(text);
  }
}

async function readBoundedHttpBody(response: Response, serverName: string): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_MCP_HTTP_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new McpProtocolError(
          `MCP HTTP server "${serverName}" exceeded the ${MAX_MCP_HTTP_BODY_BYTES}-byte response limit`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function createMcpClient(
  server: McpServerDef,
  options: McpClientOptions = {},
): Promise<McpClient> {
  const client: McpClient =
    server.transport === "stdio"
      ? new StdioMcpClient(server, options)
      : new HttpMcpClient(server, options);
  try {
    await client.initialize();
    return client;
  } catch (error) {
    await client.disconnect().catch(() => undefined);
    throw error;
  }
}

/** Manage multiple MCP servers and namespace their tools for the agent loop. */
export class McpManager {
  private readonly clients = new Map<string, McpClient>();

  async connectAll(
    servers: Record<string, McpServerDef>,
    options: McpClientOptions = {},
  ): Promise<{ connected: string[]; errors: Array<{ server: string; error: string }> }> {
    const connected: string[] = [];
    const errors: Array<{ server: string; error: string }> = [];
    for (const [name, config] of Object.entries(servers)) {
      if (config.disabled) continue;
      try {
        const client = await createMcpClient({ ...config, name: config.name ?? name }, options);
        this.clients.set(name, client);
        connected.push(name);
      } catch (error) {
        errors.push({ server: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { connected, errors };
  }

  async tools(): Promise<Array<ToolSpec & { server: string; originalName: string }>> {
    const result: Array<ToolSpec & { server: string; originalName: string }> = [];
    for (const [server, client] of this.clients) {
      for (const tool of await client.listTools()) {
        result.push({
          ...tool,
          name: qualifyMcpTool(server, tool.name),
          server,
          originalName: tool.name,
        });
      }
    }
    return result;
  }

  async callTool(qualifiedName: string, args: Record<string, unknown>): Promise<McpToolResult> {
    for (const [server, client] of this.clients) {
      for (const tool of await client.listTools()) {
        if (qualifyMcpTool(server, tool.name) === qualifiedName) {
          return client.callTool(tool.name, args);
        }
      }
    }
    throw new McpProtocolError(`Unknown MCP tool "${qualifiedName}"`);
  }

  get(server: string): McpClient | undefined {
    return this.clients.get(server);
  }

  list(): string[] {
    return [...this.clients.keys()];
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.clients.values()].map((client) => client.disconnect().catch(() => undefined)));
    this.clients.clear();
  }
}

export function qualifyMcpTool(server: string, tool: string): string {
  return `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

// Backwards-compatible simple registry for callers that already created clients.
const registry = new Map<string, McpClient>();
export const MCP_SERVERS = {
  register(name: string, client: McpClient): void {
    registry.set(name, client);
  },
  get(name: string): McpClient | undefined {
    return registry.get(name);
  },
  list(): string[] {
    return [...registry.keys()];
  },
};

function toToolMap(tools: ToolSpec[]): Record<string, ToolSpec> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

function normalizeToolResult(raw: unknown, server: string): McpToolResult {
  const record = asRecord(raw);
  if (!record) throw new McpProtocolError(`MCP server "${server}" returned an invalid tools/call result`);
  const content = Array.isArray(record.content)
    ? record.content.filter(isRecord).map((block) => ({ ...block, type: String(block.type ?? "text") }))
    : [];
  return {
    content,
    isError: record.isError === true,
    structuredContent: isRecord(record.structuredContent) ? record.structuredContent : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}
