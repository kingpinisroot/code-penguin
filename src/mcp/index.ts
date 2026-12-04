// PENGUIN: MCP server definitions and config types.
export interface McpServerDef {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export type McpServerConfig = Record<string, McpServerDef>;
