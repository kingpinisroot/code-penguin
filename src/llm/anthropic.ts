// PENGUIN: Anthropic Messages API provider.
// Implements the normalized LlmProvider contract against POST /v1/messages.
// Anthropic differs from OpenAI-compatible backends: system prompts are a
// top-level field, messages strictly alternate, and tool results are content
// blocks inside a user message. This provider translates the normalized
// conversation into that shape.

import type {
  ChatMessage,
  ChatRequest,
  LlmProvider,
  ProviderResponse,
  ProviderToolCall,
  ProviderToolSpec,
} from "./provider.js";
import {
  describeError,
  isAbortError,
  ProviderHttpError,
  ProviderNetworkError,
  ProviderResponseError,
  readResponseText,
  readResponseBody,
  sanitizeSnippet,
} from "./errors.js";

export interface AnthropicOptions {
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  /** Anthropic requires an explicit completion budget. Default 4096. */
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOKENS = 4096;
const ANTHROPIC_VERSION = "2023-06-01";

interface WireMessage {
  role: "user" | "assistant";
  content: Array<Record<string, unknown>>;
}

export class AnthropicProvider implements LlmProvider {
  id = "anthropic";
  private baseUrl: string;
  private apiKey?: string;
  private defaultModel: string;
  private maxTokens: number;
  private timeoutMs: number;
  private fetchImpl: typeof fetch;

  constructor(opts: AnthropicOptions) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.defaultModel ?? "claude-sonnet-4-5";
    this.maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as typeof fetch);
  }

  private get messagesUrl(): string {
    return this.baseUrl.endsWith("/v1")
      ? `${this.baseUrl}/messages`
      : `${this.baseUrl}/v1/messages`;
  }

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const model = req.model ?? this.defaultModel;
    const { system, messages } = buildWireConversation(req.messages);
    if (messages.length === 0) {
      throw new ProviderResponseError(
        "Anthropic: at least one non-system message is required",
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens: this.maxTokens,
      messages,
    };
    if (system) body.system = system;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map(toWireTool);
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.messagesUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new ProviderNetworkError(
        `Network error contacting Anthropic: ${describeError(error, this.apiKey)}`,
      );
    }

    if (!res.ok) {
      const safeBody = await readResponseText(res, this.apiKey);
      throw new ProviderHttpError(res.status, safeBody);
    }

    const text = await readResponseBody(res);
    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object");
      }
      data = parsed as Record<string, unknown>;
    } catch (error) {
      throw new ProviderResponseError(
        `Anthropic returned invalid JSON: ${sanitizeSnippet(
          text || (error as Error).message,
          this.apiKey,
        )}`,
        res.status,
      );
    }

    return normalizeAnthropicResponse(data, res.status);
  }
}

/**
 * Convert normalized messages into Anthropic's shape:
 * - all system messages concatenated into the top-level `system` field,
 * - consecutive same-role messages merged (Anthropic requires alternating
 *   turns; the common case is several tool results in a row),
 * - assistant tool calls become `tool_use` blocks,
 * - tool messages become `tool_result` blocks inside a user turn.
 */
function buildWireConversation(messages: ChatMessage[]): {
  system: string | undefined;
  messages: WireMessage[];
} {
  const systemParts: string[] = [];
  const wire: WireMessage[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      if (message.content) systemParts.push(message.content);
      continue;
    }

    const role: "user" | "assistant" = message.role === "assistant" ? "assistant" : "user";
    const blocks = toContentBlocks(message);
    if (blocks.length === 0) continue;

    const last = wire[wire.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      wire.push({ role, content: blocks });
    }
  }

  const system = systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
  return { system, messages: wire };
}

function toContentBlocks(message: ChatMessage): Array<Record<string, unknown>> {
  if (message.role === "assistant") {
    const blocks: Array<Record<string, unknown>> = [];
    if (message.content) blocks.push({ type: "text", text: message.content });
    for (const call of message.toolCalls ?? []) {
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: call.args,
      });
    }
    return blocks;
  }

  if (message.role === "tool") {
    return [
      {
        type: "tool_result",
        tool_use_id: message.toolCallId ?? "",
        content: message.content,
      },
    ];
  }

  // Plain user message.
  return message.content ? [{ type: "text", text: message.content }] : [];
}

function toWireTool(tool: ProviderToolSpec): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

function normalizeAnthropicResponse(
  data: Record<string, unknown>,
  status: number,
): ProviderResponse {
  if (!Array.isArray(data.content)) {
    throw new ProviderResponseError(
      'Anthropic response is missing a non-empty "content" array',
      status,
    );
  }

  let content = "";
  const toolCalls: ProviderToolCall[] = [];
  for (const block of data.content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      content += b.text;
    } else if (b.type === "tool_use") {
      const name = typeof b.name === "string" ? b.name : "";
      if (!name) {
        throw new ProviderResponseError(
          "Anthropic returned a tool_use block without a name",
          status,
        );
      }
      toolCalls.push({
        id: typeof b.id === "string" && b.id ? b.id : `anthropic-${toolCalls.length + 1}`,
        name,
        args: isRecord(b.input) ? b.input : {},
      });
    }
  }

  const usage = isRecord(data.usage) ? data.usage : undefined;
  const promptTokens = numOrUndef(usage?.input_tokens);
  const completionTokens = numOrUndef(usage?.output_tokens);

  return {
    content,
    toolCalls,
    finishReason: typeof data.stop_reason === "string" ? data.stop_reason : "stop",
    usage: usage
      ? {
          promptTokens,
          completionTokens,
          totalTokens:
            promptTokens !== undefined && completionTokens !== undefined
              ? promptTokens + completionTokens
              : undefined,
        }
      : undefined,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
