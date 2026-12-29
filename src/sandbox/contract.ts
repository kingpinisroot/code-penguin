import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { DenyRules } from "./deny-rules.js";
import type { SandboxMode, SandboxNetwork } from "./index.js";

export type EnforcementStatus = "full" | "partial" | "unavailable";
export type SandboxProcess = ChildProcessByStdio<Writable | null, Readable, Readable>;
export type SandboxFailureKind = "policy-denied" | "backend-unavailable" | "setup-failed" | "runtime-unavailable";

export interface EnforcementReport {
  provider: string;
  status: EnforcementStatus;
  mode: SandboxMode;
  network: SandboxNetwork | "application";
  required: readonly string[];
  enforced: readonly string[];
  missing: readonly string[];
  limitations: readonly string[];
}

export interface RuntimeMount {
  source: string;
  destination: string;
  dev: string;
  ino: string;
  directory: boolean;
}

export interface RuntimeLink {
  target: string;
  destination: string;
}

export type ProcessCompletion =
  | { status: "exited"; code: number | null; signal: NodeJS.Signals | null }
  | { status: "cancelled"; code: number | null; signal: NodeJS.Signals | null }
  | { status: "runtime-unavailable"; code: number | null; signal: NodeJS.Signals | null; detail: string };

export interface SandboxExecution {
  child: SandboxProcess;
  enforcement: EnforcementReport;
  completion: Promise<ProcessCompletion>;
  warnings?: readonly string[];
  failureWarnings?: readonly string[];
  /**
   * After the command: resolves once none of its processes is left and Git's files are as they should be, usually within
   * a few milliseconds and at the latest after two seconds, with what to tell about that.
   */
  settled?: () => Promise<readonly string[]>;
}

export interface SandboxRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: "ignore" | "pipe";
  signal?: AbortSignal;
  onWarning?: (warning: string, onlyOnFailure?: boolean) => void;
  /** Called when the command starts, with the promise behind `SandboxExecution.settled`. */
  onStart?: (settled: Promise<readonly string[]>) => void;
  toolEnvironment?: NodeJS.ProcessEnv;
  runtimeMounts?: readonly RuntimeMount[];
  runtimeLinks?: readonly RuntimeLink[];
  runtimePathDirs?: readonly string[];
}

export interface SandboxPolicy {
  readonly mode: SandboxMode;
  readonly workspaceRoot: string;
  readonly network: SandboxNetwork;
  readonly denyPaths: readonly string[];
  /** Owner-approved host directories mounted read-only into isolated shells. */
  readonly readPaths: readonly string[];
  /** Verified active plugin directories (real paths), mounted read-only into isolated shells. */
  readonly pluginReadRoots?: readonly string[];
  readonly runtimeExecutables: readonly string[];
  readonly allowExternalMcp: boolean;
  readonly required: readonly string[];
  /** The rules behind `isPathDenied`, as data for the workspace scan's worker thread. */
  readonly denyRules: DenyRules;
  isPathDenied(absolute: string, relative?: string): boolean;
}

export interface SandboxProvider {
  readonly name: string;
  enforcement(policy: SandboxPolicy): EnforcementReport;
  execute(request: SandboxRequest, policy: SandboxPolicy): Promise<SandboxProcess>;
}

export class SandboxFailure extends Error {
  constructor(readonly kind: SandboxFailureKind, message: string, readonly enforcement?: EnforcementReport) {
    super(message.toWellFormed());
    this.name = "SandboxFailure";
  }
}
