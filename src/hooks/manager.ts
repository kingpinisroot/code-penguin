// PENGUIN: Hook manager - lifecycle hooks for agent events (M3).
import { spawn } from "child_process";
import type { SandboxManager } from "../sandbox/manager.js";
import type { HookEvent, HookDef } from "./index.js";

const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
const MAX_HOOK_OUTPUT = 64 * 1024;

export interface HookResult {
  allowed: boolean;
  transformedData?: unknown;
  error?: string;
}

const ABORTED_HOOK: HookResult = { allowed: false, error: "Hook aborted" };

export interface HookManagerOptions {
  /** Environment for hook processes. The CLI supplies a credential-scrubbed map. */
  env?: NodeJS.ProcessEnv;
  sandbox?: SandboxManager;
  workspace?: string;
}

export class HookManager {
  private hooks: Map<HookEvent, HookDef[]> = new Map();
  private env: NodeJS.ProcessEnv;

  constructor(private readonly options: HookManagerOptions = {}) {
    this.env = options.env ?? process.env;
  }

  async loadHooks(configHooks: HookDef[]): Promise<void> {
    this.hooks.clear();
    for (const h of configHooks) {
      if (h.matcher) {
        try {
          new RegExp(h.matcher);
        } catch (error) {
          throw new Error(
            `Invalid hook matcher for ${h.event}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const existing = this.hooks.get(h.event) ?? [];
      existing.push(h);
      this.hooks.set(h.event, existing);
    }
  }

  async run(event: HookEvent, data: unknown, signal?: AbortSignal): Promise<HookResult> {
    if (signal?.aborted) return { ...ABORTED_HOOK };
    const eventHooks = this.hooks.get(event) ?? [];
    if (eventHooks.length === 0) {
      return { allowed: true, transformedData: data };
    }

    let currentData = data;

    for (const hook of eventHooks) {
      if (hook.matcher) {
        const matcher = new RegExp(hook.matcher);
        if (!matchesStringValue(matcher, currentData) && !matcher.test(JSON.stringify(currentData) ?? "")) continue;
      }

      const result = await this.executeHook(hook, event, currentData, signal);
      if (signal?.aborted) return { ...ABORTED_HOOK };
      if (!result.allowed) {
        return result;
      }
      if (result.transformedData !== undefined) {
        currentData = result.transformedData;
      }
    }

    return signal?.aborted ? { ...ABORTED_HOOK } : { allowed: true, transformedData: currentData };
  }

  private async executeHook(hook: HookDef, event: HookEvent, data: unknown, signal?: AbortSignal): Promise<HookResult> {
    if (signal?.aborted) return { ...ABORTED_HOOK };
    const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(hook.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
    const workspace = this.options.workspace ?? process.cwd();
    let child;
    try {
      child = this.options.sandbox
        ? await this.options.sandbox.spawn("/bin/sh", ["-c", hook.command], workspace, this.env, "pipe", signal)
        : spawn("sh", ["-c", hook.command], { stdio: ["pipe", "pipe", "pipe"], env: this.env, detached: process.platform !== "win32" });
    } catch (error) {
      return signal?.aborted ? { ...ABORTED_HOOK } : { allowed: false, error: error instanceof Error ? error.message : String(error) };
    }
    const stdin = child.stdin!;
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let outputLimitExceeded = false;

      const finish = (result: HookResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const killGroup = (): void => {
        if (!child.pid) return;
        try {
          if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };

      const onAbort = (): void => {
        killGroup();
        finish({ ...ABORTED_HOOK });
      };

      const timer = setTimeout(() => {
        killGroup();
        finish({ allowed: false, error: `Hook timed out after ${timeout}ms` });
      }, timeout);
      timer.unref?.();

      const append = (current: string, chunk: Buffer): string => {
        if (current.length >= MAX_HOOK_OUTPUT) {
          outputLimitExceeded = true;
          return current;
        }
        const next = current + chunk.toString();
        if (next.length > MAX_HOOK_OUTPUT) {
          outputLimitExceeded = true;
          return next.slice(0, MAX_HOOK_OUTPUT);
        }
        return next;
      };

      child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });

      stdin.on("error", () => {
        // EPIPE is expected when a hook exits without reading stdin.
      });

      child.on("close", (code) => {
        if (settled) return;
        if (outputLimitExceeded) {
          finish({ allowed: false, error: `Hook output exceeded ${MAX_HOOK_OUTPUT} bytes` });
          return;
        }
        if (code === 0) {
          // A hook may log to stdout before its decision. Treat a JSON object
          // on its own line as the response; if that object is malformed or
          // not an object, fail closed rather than silently allowing the tool.
          const trimmed = stdout.trim();
          const firstBrace =
            trimmed.startsWith("{") ? 0 : trimmed.indexOf("\n{");
          const candidate = firstBrace >= 0 ? trimmed.slice(firstBrace).trim() : "";
          let transformedData = data;
          if (candidate) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(candidate);
            } catch {
              finish({ allowed: false, error: "Hook returned malformed JSON" });
              return;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              finish({ allowed: false, error: "Hook returned a non-object JSON response" });
              return;
            }
            const response = parsed as { allowed?: unknown; data?: unknown; error?: unknown };
            if (response.allowed === false) {
              finish({
                allowed: false,
                error:
                  typeof response.error === "string" && response.error
                    ? response.error
                    : "Hook denied",
              });
              return;
            }
            if (response.data !== undefined) transformedData = response.data;
          }
          finish({ allowed: true, transformedData });
        } else {
          finish({
            allowed: false,
            error: `Hook failed (exit ${code}): ${stderr.trim().slice(0, 4096)}`,
          });
        }
      });

      child.on("error", (err) => {
        finish({ allowed: false, error: `Hook error: ${err.message}` });
      });

      // Cancellation can arrive while awaiting sandbox setup.
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else stdin.end(JSON.stringify({ event, data }));
    });
  }

  hasHooks(event: HookEvent): boolean {
    return (this.hooks.get(event)?.length ?? 0) > 0;
  }
}


// Retain JSON matchers and also test original values before JSON escaping.
function matchesStringValue(matcher: RegExp, data: unknown): boolean {
  if (typeof data === "string") return matcher.test(data);
  return data !== null && typeof data === "object" &&
    Object.values(data).some((value) => matchesStringValue(matcher, value));
}
