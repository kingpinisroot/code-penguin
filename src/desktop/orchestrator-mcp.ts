// The loopback MCP endpoint of a run's orchestrator (see orchestrator.ts).
//
// External runtimes reach the delegation tools here over Streamable HTTP,
// authenticated by a per-run bearer token from OrchestratorRegistry. This is
// the lowest of the orchestrator modules: the shared limits live here, and it
// imports nothing from the others at runtime.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failedDelegation, isDesktopTool, isOrchestratorTool, orchestratorInstructions, ORCHESTRATOR_MCP_NAME, ORCHESTRATOR_TOOL_NAMES,
  ORCHESTRATOR_TOOL_SPECS } from "../runtime/orchestrator-tools.js";
import { redactSecretsInString } from "../sessions/index.js";
import { VERSION } from "../version.js";
import type { RunOrchestrator } from "./orchestrator.js";

/** The desktop route serving the loopback MCP endpoint. */
export const ORCHESTRATOR_MCP_PATH = "/api/internal/orchestrator-mcp";

export const ORCHESTRATOR_LIMITS = Object.freeze({
  /** MCP request body. */
  bodyBytes: 256 * 1024,
  /** delegate_task `task`, like a chat prompt. */
  taskBytes: 48 * 1024,
  title: 80,
  search: 200,
  /** Models listed per runtime or provider by orchestrator_capabilities. */
  modelsPerTarget: 40,
  /** Characters of a delegate's answer returned to the lead model. */
  output: 50_000,
  /** Per-runtime model catalog wait in orchestrator_capabilities. */
  catalogTimeoutMs: 22_000,
  /** Characters kept per transcript text entry while a delegate runs. */
  entryText: 16_384,
  entries: 100,
  task: 2000,
  summary: 4000,
  error: 1000,
});

export function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * What the loopback MCP endpoint serves for one token: a run's orchestrator (delegation and the
 * lead's desktop tools), or a delegate's Penguin shell alone, without delegate or capabilities.
 */
export type OrchestratorEndpoint = Pick<RunOrchestrator, "tools" | "addSecrets" | "scrub">
  & Partial<Pick<RunOrchestrator, "delegate" | "capabilities" | "taskStatus" | "taskCancel">>;

/**
 * Per-run bearer tokens for the loopback MCP endpoint. A token is 32 random
 * bytes (hex), compared in constant time, and revoked when its run ends.
 */
export class OrchestratorRegistry {
  private readonly entries = new Map<string, { token: Buffer; orchestrator: OrchestratorEndpoint; dispose(): void }>();

  register(orchestrator: OrchestratorEndpoint, signal?: AbortSignal): { token: string; revoke(): void } {
    const token = randomBytes(32).toString("hex");
    orchestrator.addSecrets?.([token, `Bearer ${token}`]);
    const key = createHash("sha256").update(token).digest("hex");
    const revoke = () => {
      const entry = this.entries.get(key);
      if (!entry) return;
      this.entries.delete(key);
      entry.dispose();
    };
    const dispose = () => signal?.removeEventListener("abort", revoke);
    this.entries.set(key, { token: Buffer.from(token), orchestrator, dispose });
    if (signal?.aborted) revoke();
    else signal?.addEventListener("abort", revoke, { once: true });
    return { token, revoke };
  }

  /** The run for an `Authorization: Bearer <token>` header, if the token is live. */
  lookup(authorization: unknown): OrchestratorEndpoint | undefined {
    if (typeof authorization !== "string") return undefined;
    const match = /^Bearer ([a-f0-9]{64})$/.exec(authorization.trim());
    if (!match) return undefined;
    const entry = this.entries.get(createHash("sha256").update(match[1]).digest("hex"));
    const given = Buffer.from(match[1]);
    return entry && entry.token.length === given.length && timingSafeEqual(entry.token, given) ? entry.orchestrator : undefined;
  }

  get size() { return this.entries.size; }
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

/** The MCP `tools/call` result for an orchestrator call. */
function toolResult(value: unknown, isError: boolean) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], isError };
}

/**
 * Streamable HTTP MCP (JSON responses only) for the delegation tools. The
 * caller has already checked the Host header. Requests carrying an Origin
 * header are refused: the runtimes' MCP clients never send one, browsers do.
 */
export async function handleOrchestratorMcpRequest(request: IncomingMessage, response: ServerResponse,
  registry: OrchestratorRegistry): Promise<void> {
  if (request.method !== "POST") {
    sendJson(response, 405, rpcError(null, -32000, "Method not allowed."), { Allow: "POST" });
    return;
  }
  if (request.headers.origin !== undefined) {
    sendJson(response, 403, rpcError(null, -32000, "Browser requests are not accepted."));
    return;
  }
  const orchestrator = registry.lookup(request.headers.authorization);
  if (!orchestrator) {
    sendJson(response, 401, rpcError(null, -32000, "Unauthorized."));
    return;
  }
  const delegation = Boolean(orchestrator.delegate && orchestrator.capabilities);
  const rawType = request.headers["content-type"];
  const mediaType = typeof rawType === "string" ? rawType.split(";", 1)[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    sendJson(response, 415, rpcError(null, -32000, "Send application/json."));
    return;
  }
  let body: string | undefined;
  try { body = await readBody(request, ORCHESTRATOR_LIMITS.bodyBytes); }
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
  if (typeof method !== "string") {
    // A response to a server request: none are ever sent, so there is nothing to correlate.
    response.writeHead(202).end();
    return;
  }
  if (id === undefined || id === null) {
    response.writeHead(202).end();
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") {
    sendJson(response, 400, rpcError(null, -32600, "Invalid request ID."));
    return;
  }
  const params = plain(message.params) ? message.params : {};
  const reply = (result: unknown) => sendJson(response, 200, { jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion)
      ? params.protocolVersion : "2025-06-18";
    reply({ protocolVersion: requested, capabilities: { tools: { listChanged: false } },
      serverInfo: { name: ORCHESTRATOR_MCP_NAME, title: "Code Penguin orchestrator", version: VERSION },
      instructions: orchestratorInstructions(orchestrator.tools?.specs.map(({ name }) => name), delegation) });
  } else if (method === "ping") reply({});
  else if (method === "tools/list") {
    // Antigravity loads MCP tools lazily behind `call_mcp_tool` unless a tool asks to be loaded eagerly.
    reply({
      tools: [...(delegation ? ORCHESTRATOR_TOOL_SPECS : []), ...(orchestrator.tools?.specs ?? [])].map(({ name, description, inputSchema }) => ({
        name, description, inputSchema, _meta: { "antigravity/alwaysLoad": true },
      })),
    });
  } else if (method === "tools/call") {
    const name = params.name;
    const desktopTools = orchestrator.tools?.specs.map((spec) => spec.name) ?? [];
    if (!(delegation && isOrchestratorTool(name)) && !(isDesktopTool(name) && desktopTools.includes(name))) {
      sendJson(response, 200, rpcError(id, -32602,
        `Unknown tool. Available: ${[...(delegation ? ORCHESTRATOR_TOOL_NAMES : []), ...desktopTools].join(", ")}.`));
      return;
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!plain(args)) {
      reply(toolResult("Tool arguments must be an object.", true));
      return;
    }
    // A client that disconnects stops its own delegated task, unless the task runs in the background.
    const controller = new AbortController();
    const disconnect = () => { if (!response.writableEnded) controller.abort(); };
    response.once("close", disconnect);
    const presentedToken = typeof request.headers.authorization === "string"
      ? /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization.trim())?.[1] : undefined;
    const scrubText = (raw: string) => {
      const stripped = presentedToken ? raw.replaceAll(`Bearer ${presentedToken}`, "[redacted]").replaceAll(presentedToken, "[redacted]") : raw;
      return orchestrator.scrub ? orchestrator.scrub(stripped) : redactSecretsInString(stripped);
    };
    try {
      const value = isDesktopTool(name) ? await orchestrator.tools!.call(name, args, undefined, controller.signal) : name === "delegate_task"
        ? await orchestrator.delegate!(args, { signal: controller.signal })
        : name === "task_status" ? orchestrator.taskStatus!(args) : name === "task_cancel" ? orchestrator.taskCancel!(args)
          : await orchestrator.capabilities!(args);
      const serialized = scrubText(typeof value === "string" ? value : JSON.stringify(value));
      reply(toolResult(serialized, failedDelegation(name, value)));
    } catch (error) {
      reply(toolResult(scrubText(error instanceof Error ? error.message : String(error)), true));
    } finally {
      response.off("close", disconnect);
    }
  } else sendJson(response, 200, rpcError(id, -32601, "Method not found."));
}
