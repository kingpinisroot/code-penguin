// PENGUIN: shared types for tools (breaks circular imports).
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

export const TOOL_REGISTRY: Map<string, ToolSpec> = new Map();