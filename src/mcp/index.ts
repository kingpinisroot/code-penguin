// PENGUIN: MCP server definition placeholder.
export interface McpServerDef {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  url?: string;
}
