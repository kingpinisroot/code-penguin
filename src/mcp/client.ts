import { redactSecretsInString } from "../sessions/index.js";
import { eligibleResource, resourceHandle, resourceResult, resourceSpec, RESOURCE_TOOL } from "./resources.js";
import { MCP_PROTOCOL_VERSION, mcpCredentialHeader, SUPPORTED_MCP_PROTOCOL_VERSIONS } from "./index.js";
import { isLoopbackHostname } from "../util/loopback.js";
// PENGUIN: dependency-free MCP client for stdio and Streamable HTTP servers.
// Protocol: JSON-RPC 2.0, MCP 2025-06-18. Stdio uses one JSON object per line.
import { StringDecoder } from "node:string_decoder";
import { signalProcessGroup } from "../util/processGroup.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerDef } from "./index.js";
import type { ToolSpec } from "../tools/types.js";
import { VERSION } from "../version.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { EnforcementReport } from "../sandbox/contract.js";
import { DEFAULT_MCP_CALL_LIMIT_MS, isMcpCallLimit, MAX_MCP_CALL_LIMIT_MS, MCP_REQUEST_LIMIT_MS, startDeadline, type Deadline } from "./limits.js";

const MAX_MCP_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_MCP_HTTP_BODY_BYTES = 8 * 1024 * 1024;
/** The requests that run a tool. They get the server's own limit; everything else keeps the short one. */
const CALL_METHODS = new Set(["tools/call", "resources/read"]);
/** JSON-RPC code of the MCP SDKs for a request the client gave up on. Like every code, it means that the connection is still good. */
const REQUEST_STOPPED = -32001;
const METHOD_NOT_FOUND = -32601;
const MAX_RESOURCE_PAGES = 4;
const MAX_RESOURCE_RESULTS = 100;
const SECRET_ENV_NAME_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
const TRIVIAL_SECRET_VALUES = new Set(["0", "1", "true", "false", "yes", "no", "on", "off"]);

function isRedactedSecret(value: string | undefined, minLength = 4): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed.length >= minLength && !TRIVIAL_SECRET_VALUES.has(trimmed.toLowerCase());
}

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

export interface McpResource {
  uri: string;
  name: string;
  mimeType?: string;
}

export interface McpClient {
  readonly serverName: string;
  readonly enforcement: EnforcementReport;
  connected: boolean;
  initialize(): Promise<void>;
  /** A tool call is open. A server that does one thing at a time answers nothing else until it ends. */
  readonly busy: boolean;
  ping(): Promise<void>;
  readResource(uri: string): Promise<McpToolResult>;
  listTools(): Promise<ToolSpec[]>;
  listResources(): Promise<{ resources: McpResource[]; truncated: boolean }>;
  /** `signal` stops this one call; the connection stays. */
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult>;
  disconnect(): Promise<void>;
}

export interface McpClientOptions {
  /** Limit of every request, except calls to a server with its own `timeoutMs`. */
  timeoutMs?: number;
  healthIntervalMs?: number;
  env?: NodeJS.ProcessEnv;
  clientVersion?: string;
  sandbox?: SandboxManager;
  signal?: AbortSignal;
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
  /** Stop watching the time limit. */
  release: () => void;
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
  enforcement: EnforcementReport;
  protected nextId = 1;
  protected pending = new Map<RpcId, Pending>();
  protected tools: ToolSpec[] = [];
  protected initialized = false;
  /** Negotiated in initialize; HTTP requests repeat it from then on. */
  protected protocolVersion?: string;
  private supportsResources = false;
  private supportsTools = true;
  private revision = 0;
  private loadedRevision = -1;
  private resources: McpResource[] = [];
  private loading?: Promise<void>;
  protected readonly timeoutMs: number;
  private readonly callTimeoutMs: number;
  /** Open tool calls by request ID, which is also their progress token. */
  private readonly calls = new Map<unknown, Deadline>();
  /** A call ran out of time, and the server has not shown since that it still answers. */
  private overdue = false;
  private replies: Promise<unknown> = Promise.resolve();
  protected readonly clientVersion: string;
  private readonly secrets: string[];
  private closing?: Promise<void>;

  readonly serverName: string;

  constructor(
    protected readonly server: McpServerDef,
    protected readonly options: McpClientOptions = {},
  ) {
    this.serverName = server.name;
    this.timeoutMs = options.timeoutMs ?? MCP_REQUEST_LIMIT_MS;
    this.callTimeoutMs = isMcpCallLimit(server.timeoutMs) ? server.timeoutMs : options.timeoutMs ?? DEFAULT_MCP_CALL_LIMIT_MS;
    this.clientVersion = options.clientVersion ?? VERSION;
    this.enforcement = options.sandbox?.enforcement() ?? {
      provider: "none", status: "unavailable", mode: "workspace-write", network: "blocked",
      required: ["explicit sandbox context"], enforced: [], missing: ["explicit sandbox context"],
      limitations: ["MCP execution requires an explicit sandbox context."],
    };
    this.secrets = [];
    this.addSecrets(Object.entries(options.env ?? process.env)
      .filter(([name, value]) => SECRET_ENV_NAME_RE.test(name) && isRedactedSecret(value, 6))
      .map(([, value]) => value!));
  }

  protected abstract sendRequest(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Send a message that has no response: a notification, or the answer to a request of the server. */
  protected abstract send(message: Record<string, unknown>): Promise<void>;
  protected abstract closeTransport(): Promise<void>;

  get busy(): boolean {
    return this.calls.size > 0;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    try {
      const result = await this.sendRequest("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "code-penguin", version: this.clientVersion },
      });
      const info = asRecord(result);
      if (!info || typeof info.protocolVersion !== "string") {
        throw new McpProtocolError(`MCP server "${this.serverName}" returned an invalid initialize result`);
      }
      if (!SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(info.protocolVersion)) {
        throw new McpProtocolError(`MCP server "${this.serverName}" uses unsupported protocol version ` +
          `${info.protocolVersion.slice(0, 40)}; supported: ${SUPPORTED_MCP_PROTOCOL_VERSIONS.join(", ")}`);
      }
      this.protocolVersion = info.protocolVersion;
      this.supportsResources = Boolean(asRecord(asRecord(info.capabilities)?.resources));
      this.supportsTools = !this.supportsResources || Boolean(asRecord(asRecord(info.capabilities)?.tools));
      await this.send({ method: "notifications/initialized" });
      this.connected = true;
      this.initialized = true;
      await this.listTools();
    } catch (error) {
      if (error instanceof McpProtocolError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("ECONNREFUSED") || message.includes("connect")) {
        throw new McpProtocolError(`MCP server "${this.serverName}" connection refused — is the server running?`);
      }
      if (message.includes("ENOENT") || message.includes("not found")) {
        throw new McpProtocolError(`MCP server "${this.serverName}" executable not found — check the command path`);
      }
      if (message.includes("EACCES") || message.includes("permission")) {
        throw new McpProtocolError(`MCP server "${this.serverName}" permission denied — check executable permissions`);
      }
      throw new McpProtocolError(`MCP server "${this.serverName}" initialization failed: ${message}`);
    }
  }

  async ping() {
    this.requireConnected();
    await this.sendRequest("ping", {});
    this.overdue = false;
  }

  private async refresh(revision: number) {
    const discovered = this.supportsTools ? await this.fetchTools() : [];
    // Reserve the local resource tool name on resource-capable servers.
    const tools = this.supportsResources ? discovered.filter(({ name }) => name !== RESOURCE_TOOL) : discovered;
    const resources = this.supportsResources ? (await this.listResources()).resources.filter(({ uri }) => eligibleResource(uri)) : [];
    this.requireConnected();
    if (resources.length) tools.push(resourceSpec(resources));
    this.resources = resources;
    this.tools = tools;
    this.loadedRevision = revision;
  }

  async listTools(): Promise<ToolSpec[]> {
    this.requireConnected();
    if (this.loadedRevision !== this.revision) {
      this.loading ??= this.refresh(this.revision).finally(() => { this.loading = undefined; });
      await this.loading;
      if (this.loadedRevision !== this.revision) throw new McpProtocolError("MCP inventory changed during discovery.");
    }
    return this.tools.map((tool) => ({ ...tool }));
  }

  async listResources(): Promise<{ resources: McpResource[]; truncated: boolean }> {
    this.requireConnected();
    const resources = new Map<string, McpResource>();
    let cursor: string | undefined;
    if (!this.supportsResources) return { resources: [], truncated: false };
    const seen = new Set<string>();
    for (let page = 0; page < MAX_RESOURCE_PAGES; page++) {
      const result = asRecord(await this.sendRequest("resources/list", cursor ? { cursor } : {}));
      if (!result || !Array.isArray(result.resources)) {
        throw new McpProtocolError(`MCP server "${this.serverName}" returned an invalid resources/list result`);
      }
      for (const raw of result.resources) {
        const resource = asRecord(raw);
        if (!resource || typeof resource.uri !== "string" || resource.uri.length > 1024 ||
            typeof resource.name !== "string" || !resource.name.trim()) continue;
        if (resources.has(resource.uri)) continue;
        if (resources.size === MAX_RESOURCE_RESULTS) return { resources: [...resources.values()], truncated: true };
        resources.set(resource.uri, { uri: resource.uri, name: resource.name.slice(0, 200),
          mimeType: typeof resource.mimeType === "string" ? resource.mimeType.slice(0, 120) : undefined });
      }
      cursor = typeof result.nextCursor === "string" && result.nextCursor.length > 0 ? result.nextCursor : undefined;
      if (!cursor) return { resources: [...resources.values()], truncated: false };
      if (seen.has(cursor) || cursor.length > 4096) break;
      seen.add(cursor);
    }
    return { resources: [...resources.values()], truncated: true };
  }

  async readResource(uri: string): Promise<McpToolResult> {
    await this.listTools();
    if (!this.resources.some((entry) => entry.uri === uri)) throw new McpProtocolError("Resource is not allowlisted.", -32602);
    let result;
    try { result = asRecord(await this.sendRequest("resources/read", { uri })); }
    catch (error) {
      // A server error can echo the private URI. Do not copy it into model history.
      throw new McpProtocolError("MCP resource read failed.", error instanceof McpProtocolError ? error.code : undefined);
    }
    return resourceResult(uri, result?.contents, (text) => this.redactText(text));
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
    this.requireConnected();
    if (this.loadedRevision !== this.revision) await this.listTools();
    // A server that hangs fails here, instead of using up the full limit of another call. The caller then reconnects.
    if (this.overdue && !this.busy) {
      await this.ping().catch((error: unknown) => {
        if (!(error instanceof McpProtocolError) || error.code === undefined) throw error;
      });
    }
    if (signal?.aborted) throw new McpProtocolError(`MCP request stopped (${this.serverName})`, REQUEST_STOPPED);
    if (name === RESOURCE_TOOL && this.supportsResources) {
      const match = this.resources.find(({ uri }) => resourceHandle(uri) === args.id);
      if (!match || Object.keys(args).length !== 1) throw new McpProtocolError("Resource is not allowlisted.", -32602);
      return this.readResource(match.uri);
    }
    if (!Object.prototype.hasOwnProperty.call(toToolMap(this.tools), name)) {
      throw new McpProtocolError(`Unknown MCP tool "${name}" on server "${this.serverName}"`, -32602);
    }
    const raw = await this.sendRequest("tools/call", { name, arguments: args }, signal);
    return this.redactValue(normalizeToolResult(raw, this.serverName));
  }

  disconnect(): Promise<void> {
    this.options.signal?.removeEventListener("abort", this.abort);
    if (this.closing) return this.closing;
    this.connected = false;
    this.initialized = false;
    this.tools = [];
    this.resources = [];
    this.rejectAll(new McpProtocolError(`MCP server "${this.serverName}" disconnected`));
    return this.closing = this.closeTransport();
  }

  watchCancellation(): void {
    this.options.signal?.addEventListener("abort", this.abort, { once: true });
    if (this.options.signal?.aborted) this.abort();
  }

  private readonly abort = () => { void this.disconnect().catch(() => undefined); };

  protected handleMessage(message: unknown): void {
    const envelope = asRecord(message) as RpcEnvelope | undefined;
    if (!envelope) return;
    const { id, method } = envelope;
    // The server numbers its own requests, so their IDs can equal those of open calls. Only a message without a method is a response.
    if (method !== undefined) {
      if (typeof id === "number" || typeof id === "string") {
        const answer = method === "ping" ? { result: {} } : { error: { code: METHOD_NOT_FOUND, message: "Method not found" } };
        // One at a time, so a flood of requests cannot open a flood of connections.
        this.replies = this.replies.then(() => this.send({ id, ...answer })).catch(() => undefined);
      } else if (method === "notifications/progress") {
        this.calls.get(asRecord(envelope.params)?.progressToken)?.extend();
      } else if (["notifications/tools/list_changed", "notifications/resources/list_changed"].includes(method)) {
        this.revision++;
        this.tools = [];
        this.resources = [];
      }
      return;
    }
    if (id === undefined) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.release();
    if (envelope.error) {
      pending.reject(
        new McpProtocolError(
          `MCP error from "${this.serverName}": ${this.redactText(envelope.error.message ?? "unknown error")}`,
          envelope.error.code,
          this.redactValue(envelope.error.data),
        ),
      );
      return;
    }
    pending.resolve(this.redactValue(envelope.result));
  }

  /** The request as sent. Only a tool call asks for progress, because only its limit can be extended. */
  protected requestMessage(id: number, method: string, params: Record<string, unknown>) {
    return { jsonrpc: "2.0", id, method, params: CALL_METHODS.has(method) ? { ...params, _meta: { progressToken: id } } : params };
  }

  /**
   * Watch the time limit of one request until the returned function is called.
   * A request that runs out of time, or whose `signal` aborts, is cancelled at
   * the server and passed to `stop`. The server and its other calls go on.
   */
  protected watchRequest(id: number, method: string, stop: (error: McpProtocolError) => void, signal?: AbortSignal): () => void {
    const call = CALL_METHODS.has(method);
    const limitMs = call ? this.callTimeoutMs : this.timeoutMs;
    const cancel = (reason: string, hint = "") => {
      release();
      // The protocol does not allow cancelling the handshake.
      if (method !== "initialize") {
        void this.send({ method: "notifications/cancelled", params: { requestId: id, reason } }).catch(() => undefined);
      }
      // Without a code the caller gives the connection up. A busy server may answer discovery later.
      stop(new McpProtocolError(`MCP request ${reason} (${this.serverName})${hint}`, call || this.busy ? REQUEST_STOPPED : undefined));
    };
    const deadline = startDeadline(limitMs, call ? MAX_MCP_CALL_LIMIT_MS : limitMs, (ms) => {
      cancel(`timed out after ${ms}ms`, call && ms < MAX_MCP_CALL_LIMIT_MS ? ". A longer timeoutMs for this server allows more time." : "");
      if (call) this.overdue = true;
    });
    const abort = () => cancel("stopped");
    const release = () => {
      deadline.clear();
      this.calls.delete(id);
      signal?.removeEventListener("abort", abort);
    };
    if (call) this.calls.set(id, deadline);
    signal?.addEventListener("abort", abort, { once: true });
    return release;
  }

  protected rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.release();
      pending.reject(error);
    }
    this.pending.clear();
  }

  protected addSecrets(values: Array<string | undefined>): void {
    let changed = false;
    for (const value of values) {
      if (isRedactedSecret(value, 4) && !this.secrets.includes(value)) {
        this.secrets.push(value);
        changed = true;
      }
    }
    if (changed) this.secrets.sort((a, b) => b.length - a.length);
  }

  protected redactText(text: string): string {
    return redactSecretsInString(this.secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text));
  }

  protected redactValue<T>(value: T): T {
    if (typeof value === "string") return this.redactText(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item)) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.redactValue(item)])) as T;
    }
    return value;
  }

  private async fetchTools(): Promise<ToolSpec[]> {
    const result = asRecord(await this.sendRequest("tools/list", {}));
    if (!result || !Array.isArray(result.tools)) {
      throw new McpProtocolError(`MCP server "${this.serverName}" returned an invalid tools/list result`);
    }
    const tools: ToolSpec[] = [];
    const names = new Set<string>();
    for (const raw of result.tools) {
      const tool = asRecord(raw);
      if (!tool || typeof tool.name !== "string" || tool.name.length === 0 || names.has(tool.name)) continue;
      const schema = asRecord(tool.inputSchema);
      if (!schema || schema.type !== "object" || (schema.properties !== undefined && !isRecord(schema.properties)) ||
          (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string")))) {
        continue;
      }
      names.add(tool.name);
      tools.push({
        name: tool.name, description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: schema,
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
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private exited = false;

  async initialize(): Promise<void> {
    const { server, options } = this;
    options.signal?.throwIfAborted();
    if (!options.sandbox) throw new McpProtocolError("MCP execution requires an explicit sandbox context.");
    if (this.child) return super.initialize();
    const inheritedEnv = options.env ?? process.env;
    const authCredential = server.authEnv
      ? server.env?.[server.authEnv] ?? inheritedEnv[server.authEnv] ?? process.env[server.authEnv]
      : undefined;
    if (server.authEnv && !authCredential) {
      throw new McpProtocolError(`MCP stdio server "${server.name}" credential environment variable is unavailable`);
    }
    const envSecrets = Object.entries(server.env ?? {})
      .filter(([name, value]) => SECRET_ENV_NAME_RE.test(name) && isRedactedSecret(value, 6))
      .map(([, value]) => value);
    this.addSecrets([...envSecrets, authCredential]);
    if (!server.command) throw new McpProtocolError(`MCP stdio server "${server.name}" requires a command`);
    const toolEnvironment = { ...server.env, ...(server.authEnv ? { [server.authEnv]: authCredential! } : {}) };
    const execution = await options.sandbox.executeMcp(server.command, server.args ?? [],
      server.cwd, inheritedEnv, toolEnvironment, options.signal);
    this.enforcement = execution.enforcement;
    const child = execution.child as ChildProcessWithoutNullStreams;
    this.child = child;
    child.stdin.on("error", (error) => this.rejectAll(error));
    child.stdout.on("data", (chunk: Buffer) => this.consumeStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuffer = this.redactText((this.stderrBuffer + chunk.toString("utf8")).slice(-8_000));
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
    this.watchCancellation();
    options.signal?.throwIfAborted();
    try {
      await super.initialize();
    } catch (error) {
      // Files the sandbox hides are a likely cause, which the server itself cannot name.
      const hints = [...execution.warnings ?? [], ...execution.failureWarnings ?? []];
      if (!hints.length || !(error instanceof McpProtocolError)) throw error;
      throw new McpProtocolError([error.message, ...hints].join("\n"), error.code, error.data);
    }
  }

  protected sendRequest(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const child = this.requireChild();
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      const release = this.watchRequest(id, method, (error) => {
        this.pending.delete(id);
        reject(error);
      }, signal);
      this.pending.set(id, { resolve, reject, release });
    });
    child.stdin.write(JSON.stringify(this.requestMessage(id, method, params)) + "\n");
    return promise;
  }

  protected async send(message: Record<string, unknown>): Promise<void> {
    this.requireChild().stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  protected async closeTransport(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child || this.exited) return;
    child.stdin.end();
    signalProcessGroup(child, "SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
    if (!this.exited) signalProcessGroup(child, "SIGKILL");
  }

  private requireChild(): ChildProcessWithoutNullStreams {
    if (!this.child || this.exited) throw new McpProtocolError(`MCP server "${this.serverName}" is not running`);
    return this.child;
  }

  private consumeStdout(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    if (this.stdoutBuffer.length > MAX_MCP_FRAME_BYTES) {
      const error = new McpProtocolError(
        `MCP server "${this.serverName}" exceeded the ${MAX_MCP_FRAME_BYTES}-byte frame limit`,
      );
      this.connected = false;
      this.rejectAll(error);
      if (this.child) signalProcessGroup(this.child, "SIGKILL");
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
        this.stderrBuffer = this.redactText((this.stderrBuffer + `[stdout] ${line}\n`).slice(-8_000));
      }
    }
  }
}

export class HttpMcpClient extends BaseMcpClient {
  private sessionId?: string;
  private readonly shutdown = new AbortController();

  constructor(server: McpServerDef, options: McpClientOptions = {}) {
    super(server, options);
    if (!options.sandbox) throw new McpProtocolError("MCP execution requires an explicit sandbox context.");
    if (!options.sandbox.permitsExternalMcp()) throw new McpProtocolError("MCP is disabled by the sandbox policy.");
    if (!server.url) throw new McpProtocolError(`MCP HTTP server "${server.name}" requires a url`);
    let url: URL;
    try { url = new URL(server.url); }
    catch { throw new McpProtocolError(`MCP HTTP server "${server.name}" has an invalid url`); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new McpProtocolError(`MCP HTTP server "${server.name}" requires an HTTP or HTTPS url without embedded credentials`);
    }
    if (server.authType === "header" && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(server.authHeaderName ?? "")) {
      throw new McpProtocolError(`MCP HTTP server "${server.name}" requires a valid auth header name`);
    }
    const token = server.authToken ?? (server.authTokenEnv ? options.env?.[server.authTokenEnv] ?? process.env[server.authTokenEnv] : undefined);
    const loopback = isLoopbackHostname(url.hostname);
    if ((server.authType || server.authTokenEnv || server.authToken || Object.keys(server.headers ?? {}).length) && url.protocol !== "https:" && !loopback) {
      throw new McpProtocolError(`MCP HTTP server "${server.name}" requires HTTPS for authentication`);
    }
    // Tool calls and their results would cross the network unprotected, and
    // the results go straight into the model context. Local servers on this
    // computer keep plain HTTP; a remote one needs an explicit trust decision.
    if (url.protocol === "http:" && !loopback && server.allowCleartextHttp !== true) {
      throw new McpProtocolError(`MCP HTTP server "${server.name}" uses plain HTTP to a remote host. ` +
        "Use HTTPS, or set allowCleartextHttp: true for this server if you trust the network path.");
    }
    this.addSecrets([
      token,
      server.authType === "basic" && token ? Buffer.from(token, "utf8").toString("base64") : undefined,
      ...Object.values(server.headers ?? {}),
    ]);
    this.enforcement = options.sandbox?.applicationNetworkEnforcement() ?? this.enforcement;
  }

  protected async sendRequest(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const stopped = new AbortController();
    const release = this.watchRequest(id, method, (error) => stopped.abort(error), signal);
    let response: unknown;
    try { response = await this.post(this.requestMessage(id, method, params), stopped.signal); }
    // The limit can end the request before, or while, its response is read.
    catch (error) { throw stopped.signal.aborted ? stopped.signal.reason : error; }
    finally { release(); }
    const envelope = response as RpcEnvelope;
    if (!envelope || envelope.id !== id) throw new McpProtocolError("Missing or mismatched MCP response id.");
    if (envelope.error) {
      throw new McpProtocolError(
        `MCP error from "${this.serverName}": ${this.redactText(envelope.error.message ?? "unknown error")}`,
        envelope.error.code,
        this.redactValue(envelope.error.data),
      );
    }
    return this.redactValue(envelope.result);
  }

  protected async send(message: Record<string, unknown>): Promise<void> {
    await this.post({ jsonrpc: "2.0", ...message }, AbortSignal.timeout(this.timeoutMs));
  }

  protected async closeTransport(): Promise<void> {
    this.shutdown.abort();
  }

  private async post(payload: Record<string, unknown>, limit: AbortSignal): Promise<unknown> {
    this.options.signal?.throwIfAborted();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.server.headers ?? {}),
    };
    const token = this.server.authToken ?? (this.server.authTokenEnv
      ? this.options.env?.[this.server.authTokenEnv] ?? process.env[this.server.authTokenEnv]
      : undefined);
    if (this.server.authType) {
      if (!token) throw new McpProtocolError(`MCP HTTP server "${this.serverName}" credential is unavailable`);
      const [name, value] = mcpCredentialHeader(this.server.authType, token, this.server.authHeaderName);
      headers[name] = value;
    }
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
    let response: Response;
    try {
      response = await fetch(this.server.url as string, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.any([limit, this.shutdown.signal, ...(this.options.signal ? [this.options.signal] : [])]),
        redirect: "error",
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new McpProtocolError(`MCP HTTP server "${this.serverName}" request timed out after ${this.timeoutMs}ms`);
      }
      if (error instanceof TypeError && error.message.includes("fetch")) {
        throw new McpProtocolError(`MCP HTTP server "${this.serverName}" connection failed; check the endpoint and network`);
      }
      throw error;
    }
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) this.sessionId = nextSession;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      let detail = "";
      if (response.status === 401) detail = " — check the configured credential";
      else if (response.status === 403) detail = " — access forbidden";
      else if (response.status === 404) detail = " — endpoint not found";
      else if (response.status === 405) detail = " — the endpoint does not accept Streamable HTTP (legacy SSE servers are not supported)";
      else if (response.status >= 500) detail = " — server error";
      throw new McpProtocolError(`MCP HTTP server "${this.serverName}" returned ${response.status}${detail}`);
    }
    // Streamable HTTP may answer with SSE that stays open after the response.
    // Read events incrementally and stop at the matching JSON-RPC id instead
    // of waiting for the server to close the stream.
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      return this.readSseResponse(response, payload.method === undefined ? undefined : payload.id);
    }
    const text = await readBoundedHttpBody(response, this.serverName);
    // A notification may legitimately return 202/204 with an empty body.
    if (text.trim() === "") return undefined;
    try { return JSON.parse(text); }
    catch { throw new McpProtocolError(`MCP HTTP server "${this.serverName}" sent invalid JSON`); }
  }

  private async readSseResponse(response: Response, id: unknown): Promise<unknown> {
    if (!response.body) throw new McpProtocolError(`MCP HTTP server "${this.serverName}" returned an empty stream`);
    if (id === undefined) {
      // Notifications and answers need no response; do not hold the stream open.
      await response.body.cancel().catch(() => undefined);
      return undefined;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) {
          size += value.length;
          if (size > MAX_MCP_HTTP_BODY_BYTES) {
            throw new McpProtocolError(`MCP HTTP server "${this.serverName}" exceeded the ${MAX_MCP_HTTP_BODY_BYTES}-byte response limit`);
          }
          buffer += value;
        }
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() ?? "";
        if (done && buffer.trim()) events.push(buffer);
        for (const event of events) {
          const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          let parsed: unknown;
          try { parsed = JSON.parse(data); } catch {
            throw new McpProtocolError(`MCP HTTP server "${this.serverName}" sent an invalid stream event`);
          }
          const envelope = asRecord(parsed) as RpcEnvelope | undefined;
          if (envelope?.method !== undefined) {
            this.handleMessage(envelope);
            continue;
          }
          if (!envelope || envelope.id !== id) continue;
          // The caller expects a complete JSON-RPC envelope, exactly as the
          // non-streaming transport returns it.
          return this.redactValue(envelope);
        }
        if (done) {
          throw new McpProtocolError(`MCP HTTP server "${this.serverName}" ended the stream before responding`);
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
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
  options?.signal?.throwIfAborted();
  if (!options?.sandbox) throw new McpProtocolError("MCP execution requires an explicit sandbox context.");
  if (!options.sandbox.permitsExternalMcp()) {
    throw new McpProtocolError("MCP is disabled by the sandbox policy.");
  }
  // Saved or hand-written definitions can carry other transports; never guess one.
  if (server.transport !== "stdio" && server.transport !== "http") {
    const transport = String(server.transport).slice(0, 40);
    throw new McpProtocolError(`MCP server "${server.name}" uses the unsupported transport "${transport}"` +
      (transport === "sse" ? "; legacy SSE servers need a Streamable HTTP endpoint" : "; use stdio or http"));
  }
  const client =
    server.transport === "stdio"
      ? new StdioMcpClient(server, options)
      : new HttpMcpClient(server, options);
  try {
    await client.initialize();
    if (client instanceof HttpMcpClient) client.watchCancellation();
    options?.signal?.throwIfAborted();
    return client;
  } catch (error) {
    await client.disconnect().catch(() => undefined);
    throw error;
  }
}

/** Manage multiple MCP servers and namespace their tools for the agent loop. */
export class McpManager {
  private readonly clients = new Map<string, McpClient>();
  private readonly servers = new Map<string, McpServerDef>();
  private readonly reconnecting = new Map<string, Promise<void>>();
  private readonly retryAfter = new Map<string, number>();
  private options: McpClientOptions = {};
  private timer?: NodeJS.Timeout;
  private readonly stopMonitor = () => clearInterval(this.timer);
  private checking = false;
  private lifetime = new AbortController();

  private async invalidate(name: string, client: McpClient) {
    if (this.clients.get(name) !== client) return;
    this.clients.delete(name);
    await client.disconnect().catch(() => undefined);
  }

  private async reconnect(name: string, server: McpServerDef) {
    const old = this.clients.get(name);
    if (old) await this.invalidate(name, old);
    if (this.servers.get(name) !== server || this.options.signal?.aborted) return;
    try {
      const next = await createMcpClient(server, this.options);
      if (this.servers.get(name) !== server || this.options.signal?.aborted) await next.disconnect();
      else this.clients.set(name, next);
    } catch { this.retryAfter.set(name, Date.now() + 5000); }
  }

  private async ensureConnected(name: string) {
    const server = this.servers.get(name);
    if (!server || this.clients.get(name)?.connected || this.options.signal?.aborted ||
        Date.now() < (this.retryAfter.get(name) ?? 0)) return;
    if (!this.reconnecting.has(name)) {
      this.reconnecting.set(name, this.reconnect(name, server).finally(() => this.reconnecting.delete(name)));
    }
    await this.reconnecting.get(name);
  }

  async checkHealth() {
    if (this.checking || this.options.signal?.aborted) return;
    this.checking = true;
    try {
      await Promise.all([...this.servers.keys()].map(async (name) => {
        const client = this.clients.get(name);
        // An open call has its own limit, and its server may not answer before it ends.
        if (client?.connected && !client.busy) {
          try { await client.ping(); }
          catch { if (!client.busy) await this.invalidate(name, client); }
        }
        await this.ensureConnected(name);
      }));
    } finally { this.checking = false; }
  }

  async connectAll(
    servers: Record<string, McpServerDef>,
    options: McpClientOptions = {},
  ): Promise<{ connected: string[]; errors: Array<{ server: string; error: string }> }> {
    await this.closeAll();
    this.lifetime = new AbortController();
    options = { ...options, signal: options.signal
      ? AbortSignal.any([this.lifetime.signal, options.signal]) : this.lifetime.signal };
    this.options = options;
    const connected: string[] = [];
    const errors: Array<{ server: string; error: string }> = [];
    for (const [name, config] of Object.entries(servers)) {
      if (options.signal?.aborted) break;
      if (config.disabled) continue;
      const server = { ...config, name: config.name ?? name };
      this.servers.set(name, server);
      try {
        const client = await createMcpClient(server, options);
        this.clients.set(name, client);
        connected.push(name);
      } catch (error) {
        this.retryAfter.set(name, Date.now() + 5000);
        errors.push({ server: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (this.servers.size && !options.signal?.aborted) {
      this.timer = setInterval(() => void this.checkHealth(), options.healthIntervalMs ?? 30_000);
      this.timer.unref();
      options.signal?.addEventListener("abort", this.stopMonitor, { once: true });
    }
    return { connected, errors };
  }

  async tools(): Promise<Array<ToolSpec & { server: string; originalName: string }>> {
    const result = new Map<string, ToolSpec & { server: string; originalName: string }>();
    const ambiguous = new Set<string>();
    await Promise.all([...this.servers.keys()].map((name) => this.ensureConnected(name)));
    for (const [server, client] of this.clients) {
      if (!client.connected) continue;
      let tools: ToolSpec[];
      try { tools = await client.listTools(); }
      catch {
        // Discovery is repeated at the next turn; ending the server would end its open calls too.
        if (!client.connected || !client.busy) await this.invalidate(server, client);
        continue;
      }
      for (const tool of tools) {
        const name = qualifyMcpTool(server, tool.name);
        if (ambiguous.has(name)) continue;
        if (result.delete(name)) ambiguous.add(name);
        else result.set(name, { ...tool, name, server, originalName: tool.name });
      }
    }
    return [...result.values()];
  }

  async callTool(qualifiedName: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const tool = (await this.tools()).find(({ name }) => name === qualifiedName);
    const client = tool && this.clients.get(tool.server);
    if (!tool || !client) throw new McpProtocolError(`Unknown MCP tool "${qualifiedName}"`, -32602);
    try { return await client.callTool(tool.originalName, args); }
    catch (error) {
      // A call may have taken effect. Never replay it after a transport failure.
      if (!(error instanceof McpProtocolError) || error.code === undefined) await this.invalidate(tool.server, client);
      throw error;
    }
  }

  get(server: string): McpClient | undefined {
    return this.clients.get(server);
  }

  list(): string[] {
    return [...this.clients.keys()];
  }

  async closeAll(): Promise<void> {
    this.stopMonitor();
    this.options.signal?.removeEventListener("abort", this.stopMonitor);
    this.servers.clear();
    this.lifetime.abort();
    await Promise.all(this.reconnecting.values());
    this.retryAfter.clear();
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
