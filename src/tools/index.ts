// PENGUIN: tool registry and tool specification placeholder.
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

export const TOOL_REGISTRY: Map<string, ToolSpec> = new Map();
