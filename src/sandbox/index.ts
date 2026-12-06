export type SandboxMode = "off" | "workspace-write" | "read-only";
export type SandboxNetwork = "blocked" | "host";

export { SandboxFailure } from "./contract.js";
export type {
  EnforcementReport,
  ProcessCompletion,
  RuntimeLink,
  RuntimeMount,
  SandboxExecution,
  SandboxPolicy,
  SandboxProcess,
  SandboxProvider,
  SandboxRequest,
} from "./contract.js";
export { LinuxBubblewrapProvider } from "./linux.js";
