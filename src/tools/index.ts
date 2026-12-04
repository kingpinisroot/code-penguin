// PENGUIN: tool registry - bash/read/write/edit/glob/grep/... register here (M2).
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

export const TOOL_REGISTRY: Map<string, ToolSpec> = new Map();
