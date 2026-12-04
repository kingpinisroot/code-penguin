// PENGUIN: sandbox modes (M3).
export type SandboxMode = "off" | "read-only" | "workspace-write";

export interface SandboxConfig {
  mode: SandboxMode;
  denyPaths?: string[];
}
