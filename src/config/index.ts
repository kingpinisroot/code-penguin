// PENGUIN: configuration schema and defaults placeholder.
export interface PenguinConfig {
  version: 1;
  model?: { provider?: string; baseUrl?: string; name?: string };
  permissions?: { default?: "allow" | "ask" | "deny" };
  sandbox?: { mode?: "off" | "workspace-write" | "read-only" };
}

export const DEFAULT_CONFIG: PenguinConfig = {
  version: 1,
};
