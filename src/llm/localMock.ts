// PENGUIN: deterministic mock LLM provider for testing / M2 foundation.
// Hardcodes patterns → tool_calls so the loop can be verified.

export interface MockToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface MockResponse {
  content: string;
  tool_calls: MockToolCall[];
}

// Pattern map: trigger regex → synthetic tool response
const PATTERNS: Array<{ trigger: RegExp; response: MockResponse }> = [
  // file listing via bash
  {
    trigger: /ls (?<path>[^\s]+)/i,
    response: {
      content: "",
      tool_calls: [{ name: "bash", args: { command: "ls $path" } }],
    },
  },
  // read file
  {
    trigger: /read file "(?<path>[^"]+)"/i,
    response: {
      content: "",
      tool_calls: [{ name: "readFile", args: { path: "$path" } }],
    },
  },
  // write file
  {
    trigger: /write to "(?<path>[^"]+)" with (?<content>.*)/i,
    response: {
      content: "",
      tool_calls: [{ name: "writeFile", args: { path: "$path", content: "$content" } }],
    },
  },
  // glob file search
  {
    trigger: /find files matching "(?<pattern>[^"]+)"/i,
    response: {
      content: "",
      tool_calls: [{ name: "glob", args: { pattern: "$pattern" } }],
    },
  },
  // grep content in project
  {
    trigger: /search for "(?<query>[^"]+)" in project/i,
    response: {
      content: "",
      tool_calls: [{ name: "grep", args: { pattern: "$query", path: "." } }],
    },
  },
  // default: simple reply with no tool calls
  {
    trigger: /.*/s,
    response: { content: "Done (mock response).", tool_calls: [] },
  },
];

export class MockLlmProvider {
  id = "mock";

  async chat(opts: { messages: unknown[] }): Promise<MockResponse> {
    const lastMsg = messagesToText(opts.messages.at(-1) as { role?: string; content?: string });
    for (const p of PATTERNS) {
      if (p.trigger.test(lastMsg)) {
        // interpolate $VAR placeholders from match
        const match = lastMsg.match(p.trigger);
        const result: MockResponse = {
          content: "",
          tool_calls: p.response.tool_calls.map((tc) => ({
            name: tc.name,
            args: interpolateArgs(tc.args as Record<string, string>, match),
          })),
        };
        // If the pattern has no tool_calls, return simple content
        if (result.tool_calls.length === 0) {
          return p.response;
        }
        return result;
      }
    }
    return { content: "Mock: no matching pattern.", tool_calls: [] };
  }
}

function messagesToText(msg: { role?: string; content?: string }): string {
  return (msg.content ?? "") as string;
}

function interpolateArgs(
  args: Record<string, string>,
  match: RegExpMatchArray | null,
): Record<string, unknown> {
  if (!match || !match.groups) {
    return args;
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    let interpolated = v;
    // Replace $NAME placeholders with regex group values
    for (const [groupName, groupValue] of Object.entries(match.groups)) {
      if (groupValue !== undefined) {
        interpolated = interpolated.replace(new RegExp(`\\$${groupName}`, 'g'), groupValue);
      }
    }
    result[k] = interpolated;
  }
  return result;
}

// Export a singleton factory for the registry
export function createMockProvider(): MockLlmProvider {
  return new MockLlmProvider();
}