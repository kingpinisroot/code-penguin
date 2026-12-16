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
  authType?: "bearer" | "basic" | "api-key" | "header";
  authHeaderName?: string;
  /** Stdio credential variable passed only to this server; desktop values are encrypted at rest. */
  authEnv?: string;
  /** Explicit opt-in to unauthenticated plain HTTP to a non-loopback host. */
  allowCleartextHttp?: boolean;
  disabled?: boolean;
}

export type McpServerConfig = Record<string, McpServerDef>;

/** Build the documented authentication header without normalizing or storing a credential. */
export function mcpCredentialHeader(kind: NonNullable<McpServerDef["authType"]>, token: string, header?: string): [string, string] {
  if (kind === "bearer") return ["Authorization", `Bearer ${token}`];
  if (kind === "basic") {
    if (!/^[^:\r\n]+:[^\r\n]+$/.test(token)) throw new Error("Basic authentication requires username:password.");
    return ["Authorization", `Basic ${Buffer.from(token, "utf8").toString("base64")}`];
  }
  return [kind === "api-key" ? "X-API-Key" : header!, token];
}
