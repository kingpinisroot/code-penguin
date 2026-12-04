// PENGUIN: MCP client types (M4).
export interface McpServerDef {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  url?: string;
}
