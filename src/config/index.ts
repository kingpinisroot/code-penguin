// PENGUIN: configuration schema + defaults (M2).
export interface PenguinConfig {
  version: 1;
  model?: { provider?: string; baseUrl?: string; name?: string; apiKeyEnv?: string };
  permissions?: {
    default?: "allow" | "ask" | "deny";
    mode?: "default" | "accept-edits" | "plan" | "bypass";
    rules?: unknown[];
  };
  sandbox?: { mode?: "off" | "read-only" | "workspace-write"; denyPaths?: string[] };
  hooks?: unknown[];
  mcpServers?: Record<string, unknown>;
}

export const DEFAULT_CONFIG: PenguinConfig = {
  version: 1,
  model: {
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    name: "deepseek-chat",
    apiKeyEnv: "PENGUIN_API_KEY",
  },
  permissions: { default: "ask", mode: "default" },
  sandbox: { mode: "workspace-write" },
};
