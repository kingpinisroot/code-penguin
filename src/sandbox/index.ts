// PENGUIN: sandbox mode and configuration placeholder.
export type SandboxMode = "off" | "workspace-write" | "read-only";

export interface SandboxConfig {
  mode: SandboxMode;
  denyPaths?: string[];
}
