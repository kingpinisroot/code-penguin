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
  /** Runtime credential; the desktop decrypts this only before connecting. */
  authToken?: string;
  /** HTTP credential environment variable for portable CLI configuration. */
  authTokenEnv?: string;
  /** HTTP credential use. */
  authType?: "bearer" | "api-key" | "header";
  authHeaderName?: string;
  /** Stdio credential variable passed only to this server; desktop values are encrypted at rest. */
  authEnv?: string;
  disabled?: boolean;
}

export type McpServerConfig = Record<string, McpServerDef>;
