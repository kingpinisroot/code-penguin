// PENGUIN: deterministic mock LLM provider for tests and offline runs.
// Maps a small set of natural-language prompts to real harness tool calls so
// the loop can be exercised end-to-end without a network. The provider is
// stateless: the same message history always produces the same response.

import type {
  ChatMessage,
  ChatRequest,
  LlmProvider,
  ProviderResponse,
  ProviderToolCall,
} from "./provider.js";

export interface MockToolCall {
  name: string;
  args: Record<string, string>;
}

export interface MockPattern {
  trigger: RegExp;
  tool: string;
  /** Argument template; `$name` is replaced from the match's named groups. */
  args: Record<string, string>;
}

const MOCK_PATTERNS: MockPattern[] = [
  // bash: "ls src" / "run ls -la"
  { trigger: /\bls\s+(?<path>[^\s"]+)/i, tool: "bash", args: { command: "ls $path" } },
  // read: read file "a.txt" / read "a.txt"
  { trigger: /\bread(?:\s+file)?\s+"(?<path>[^"]+)"/i, tool: "readFile", args: { path: "$path" } },
  { trigger: /\bread(?:\s+file)?\s+(?<path>[^\s"]+)/i, tool: "readFile", args: { path: "$path" } },
  // write: write to "a.txt" with content
  {
    trigger: /\bwrite\s+to\s+"(?<path>[^"]+)"\s+with\s+(?<content>.+)/i,
    tool: "writeFile",
    args: { path: "$path", content: "$content" },
  },
  {
    trigger: /\bwrite\s+file\s+"(?<path>[^"]+)"\s+with\s+(?<content>.+)/i,
    tool: "writeFile",
    args: { path: "$path", content: "$content" },
  },
  // glob: find files matching "**/*.ts"
  {
    trigger: /\b(?:find|glob)\s+files?\s+matching\s+"(?<pattern>[^"]+)"/i,
    tool: "glob",
    args: { pattern: "$pattern" },
  },
  { trigger: /\bglob\s+"(?<pattern>[^"]+)"/i, tool: "glob", args: { pattern: "$pattern" } },
  // grep: search for "TODO" in project / grep "TODO" in src
  {
    trigger: /\b(?:search\s+for|grep\s+for)\s+"(?<query>[^"]+)"\s+in\s+project\b/i,
    tool: "grep",
    args: { pattern: "$query", path: "." },
  },
  {
    trigger: /\bsearch\s+for\s+"(?<query>[^"]+)"\s+in\s+(?<path>\S+)/i,
    tool: "grep",
    args: { pattern: "$query", path: "$path" },
  },
  {
    trigger: /\bgrep\s+for\s+"(?<query>[^"]+)"\s+in\s+(?<path>\S+)/i,
    tool: "grep",
    args: { pattern: "$query", path: "$path" },
  },
];

const FINAL_CONTENT = "Done (mock response).";

export class MockLlmProvider implements LlmProvider {
  id = "mock";

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const prompt = activePrompt(req.messages);

    // No prompt or the prompt's tool call has already run: finish.
    if (!prompt || hasToolResultAfterLastUser(req.messages)) {
      return { content: FINAL_CONTENT, toolCalls: [], finishReason: "stop" };
    }

    for (const pattern of MOCK_PATTERNS) {
      const match = prompt.match(pattern.trigger);
      if (!match) continue;
      const toolCall: ProviderToolCall = {
        id: "mock-1",
        name: pattern.tool,
        args: interpolateArgs(pattern.args, match.groups),
      };
      return { content: "", toolCalls: [toolCall], finishReason: "tool_calls" };
    }

    return { content: FINAL_CONTENT, toolCalls: [], finishReason: "stop" };
  }
}

/** The latest user message, or undefined when the conversation has none. */
function activePrompt(messages: ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") return message.content;
  }
  return undefined;
}

/** True when a tool already produced a result after the latest user message. */
function hasToolResultAfterLastUser(messages: ChatMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const role = messages[index].role;
    if (role === "user") return false;
    if (role === "tool") return true;
  }
  return false;
}

function interpolateArgs(
  template: Record<string, string>,
  groups: Record<string, string | undefined> | undefined,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(template)) {
    let interpolated = value;
    for (const [groupName, groupValue] of Object.entries(groups ?? {})) {
      if (groupValue === undefined) continue;
      interpolated = interpolated.split(`$${groupName}`).join(groupValue);
    }
    result[key] = interpolated;
  }
  return result;
}

/** Deterministic factory for the registry. */
export function createMockProvider(): MockLlmProvider {
  return new MockLlmProvider();
}

export { FINAL_CONTENT as MOCK_FINAL_CONTENT };
