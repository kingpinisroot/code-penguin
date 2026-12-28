// PENGUIN: Hook manager - lifecycle hooks for agent events (M3).
import type { SandboxExecution } from "../sandbox/contract.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { HookEvent, HookDef } from "./index.js";

const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
const MAX_HOOK_OUTPUT = 64 * 1024;
const MAX_MATCHER_CHARS = 400;
/** Most characters of context all session_start hooks of one run may add to the prompt. */
export const MAX_HOOK_CONTEXT = 16_000;
const CONTEXT_CUT = "\n[hook context truncated]";
const TOOL_HOOK_EVENTS = new Set<HookEvent>(["pre_tool", "post_tool", "tool_start", "tool_end", "approval_request"]);

/**
 * Reject invalid regexes, backreferences, lookarounds, chained quantifiers, and
 * quantified groups that already contain a quantifier or alternation (ReDoS).
 */
export function isSafeHookMatcher(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_MATCHER_CHARS) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [{ hasQuantifier: false, hasAlternation: false }];
  let inClass = false;
  let afterQuantifier = false;
  let afterLazy = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inClass && ((next >= "1" && next <= "9") || (next === "k" && pattern[i + 2] === "<"))) return false;
      i++;
      afterQuantifier = false;
      afterLazy = false;
      continue;
    }
    if (inClass) {
      if (ch === "]") {
        inClass = false;
        afterQuantifier = false;
        afterLazy = false;
      }
      continue;
    }
    if (ch === "[") {
      inClass = true;
      afterQuantifier = false;
      afterLazy = false;
      continue;
    }
    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const marker = pattern[i + 2];
        if (marker === "=" || marker === "!" || (marker === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!"))) {
          return false;
        }
        if (marker === ":") i += 2;
        else if (marker === "<") {
          const end = pattern.indexOf(">", i + 3);
          if (end < 0) return false;
          i = end;
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false });
      afterQuantifier = false;
      afterLazy = false;
      continue;
    }
    if (ch === "|") {
      stack[stack.length - 1].hasAlternation = true;
      afterQuantifier = false;
      afterLazy = false;
      continue;
    }
    if (ch === ")") {
      const closed = stack.length > 1 ? stack.pop()! : stack[0];
      const next = pattern[i + 1];
      const repeated = next === "+" || next === "*" || (next === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i + 1)));
      if (repeated && (closed.hasQuantifier || closed.hasAlternation)) return false;
      if (closed.hasQuantifier) stack[stack.length - 1].hasQuantifier = true;
      afterQuantifier = false;
      afterLazy = false;
      continue;
    }
    if (ch === "?") {
      if (afterQuantifier) {
        if (afterLazy) return false;
        afterLazy = true;
      } else {
        afterQuantifier = true;
        afterLazy = false;
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*") {
      if (afterQuantifier) return false;
      afterQuantifier = true;
      afterLazy = false;
      stack[stack.length - 1].hasQuantifier = true;
      continue;
    }
    if (ch === "{") {
      const braced = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(i));
      if (braced) {
        if (afterQuantifier) return false;
        i += braced[0].length - 1;
        afterQuantifier = true;
        afterLazy = false;
        stack[stack.length - 1].hasQuantifier = true;
        continue;
      }
    }
    afterQuantifier = false;
    afterLazy = false;
  }
  return true;
}

export interface HookResult {
  allowed: boolean;
  transformedData?: unknown;
  error?: string;
  /** session_start only: bounded, untrusted text the hooks offered as context for the run. */
  additionalContext?: string;
}

const ABORTED_HOOK: HookResult = { allowed: false, error: "Hook aborted" };

export interface HookManagerOptions {
  /** Environment for hook processes. The CLI supplies a credential-scrubbed map. */
  env?: NodeJS.ProcessEnv;
  sandbox?: SandboxManager;
  workspace?: string;
}

export class HookManager {
  private hooks: Map<HookEvent, Array<{ hook: HookDef; matcher?: RegExp }>> = new Map();
  private env: NodeJS.ProcessEnv;

  constructor(private readonly options: HookManagerOptions = {}) {
    this.env = options.env ?? process.env;
  }

  async loadHooks(configHooks: HookDef[]): Promise<void> {
    this.hooks.clear();
    for (const h of configHooks) {
      let matcher: RegExp | undefined;
      if (h.matcher) {
        try {
          matcher = new RegExp(h.matcher);
        } catch (error) {
          throw new Error(
            `Invalid hook matcher for ${h.event}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!isSafeHookMatcher(h.matcher)) {
          throw new Error(`Invalid hook matcher for ${h.event}: unsafe regex pattern`);
        }
      }
      const existing = this.hooks.get(h.event) ?? [];
      existing.push({ hook: h, matcher });
      this.hooks.set(h.event, existing);
    }
  }

  has(event: HookEvent): boolean {
    return this.hooks.has(event);
  }

  /** Whether any hook is configured, for whichever event. */
  hasAny(): boolean {
    return this.hooks.size > 0;
  }

  async run(event: HookEvent, data: unknown, signal?: AbortSignal): Promise<HookResult> {
    if (signal?.aborted) return { ...ABORTED_HOOK };
    const eventHooks = this.hooks.get(event) ?? [];
    if (eventHooks.length === 0) {
      return { allowed: true, transformedData: data };
    }

    let currentData = data;
    let context = "";

    for (const { hook, matcher } of eventHooks) {
      if (matcher) {
        if (hook.claudeEvent && TOOL_HOOK_EVENTS.has(event)) {
          const toolName = extractToolName(currentData);
          if (!toolName || (!matcher.test(toolName) && !(CLAUDE_TOOL_NAMES[toolName] && matcher.test(CLAUDE_TOOL_NAMES[toolName])))) {
            continue;
          }
        } else if (!matchesStringValue(matcher, currentData) && !matcher.test(JSON.stringify(currentData) ?? "")) {
          continue;
        }
      }

      const result = await this.executeHook(hook, event, currentData, signal);
      if (signal?.aborted) return { ...ABORTED_HOOK };
      if (!result.allowed) {
        return result;
      }
      if (result.transformedData !== undefined) {
        currentData = result.transformedData;
      }
      if (result.additionalContext) {
        context += `${context ? "\n\n" : ""}[from ${hook.pluginId ? `plugin ${hook.pluginId}` : "a configured hook"}]\n${result.additionalContext}`;
      }
    }

    return signal?.aborted ? { ...ABORTED_HOOK } : { allowed: true, transformedData: currentData,
      ...(context ? { additionalContext: boundedContext(context) } : {}) };
  }

  private async executeHook(hook: HookDef, event: HookEvent, data: unknown, signal?: AbortSignal): Promise<HookResult> {
    if (signal?.aborted) return { ...ABORTED_HOOK };
    const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(hook.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
    const workspace = this.options.workspace ?? process.cwd();
    const sandbox = this.options.sandbox;
    if (!sandbox) return { allowed: false, error: "Hook execution requires an explicit sandbox context." };
    const hookCwd = sandbox.getMode() === "off" ? workspace : "/workspace";
    let child: SandboxExecution["child"], ended: SandboxExecution["settled"];
    try {
      // Hook variables reach the process through the tool environment, which
      // also survives the sandbox's cleared environment. this.env stays untouched.
      const hookEnvironment: NodeJS.ProcessEnv = {
        CLAUDE_PROJECT_DIR: hookCwd,
        ...(hook.env ?? {}),
      };
      ({ child, settled: ended } = await sandbox.execute("/bin/sh", ["-c", hook.command], workspace,
        { ...this.env, ...hookEnvironment }, "pipe", signal, hookEnvironment));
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
        if (ended) void ended().then(() => resolve(result));
        else resolve(result);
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
          let additionalContext: string | undefined;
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
            const claudeDenial = claudeHookDenial(parsed as Record<string, unknown>);
            if (claudeDenial) {
              finish({ allowed: false, error: claudeDenial });
              return;
            }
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
            if (event === "session_start") additionalContext = hookContext(parsed as Record<string, unknown>);
          }
          finish({ allowed: true, transformedData, ...(additionalContext ? { additionalContext } : {}) });
        } else if (code === 2) {
          // Claude Code convention: exit status 2 blocks the action and stderr explains why.
          const reason = stderr.trim().slice(0, 4096) || stdout.trim().slice(0, 4096);
          finish({ allowed: false, error: reason ? `Hook denied: ${reason}` : "Hook denied" });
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
      else stdin.end(JSON.stringify({ event, data, ...(hook.claudeEvent ? claudeHookInput(hook.claudeEvent, data, hookCwd) : {}) }));
    });
  }

  hasHooks(event: HookEvent): boolean {
    return (this.hooks.get(event)?.length ?? 0) > 0;
  }
}

function extractToolName(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const fields = data as Record<string, unknown>;
  return typeof fields.toolName === "string" ? fields.toolName : typeof fields.tool === "string" ? fields.tool : undefined;
}


// Retain JSON matchers and also test original values before JSON escaping.
function matchesStringValue(matcher: RegExp, data: unknown): boolean {
  if (typeof data === "string") return matcher.test(data);
  return data !== null && typeof data === "object" &&
    Object.values(data).some((value) => matchesStringValue(matcher, value));
}

/** Context text of a session_start response (Claude Code's `hookSpecificOutput` or the top-level form). */
function hookContext(response: Record<string, unknown>): string | undefined {
  const specific = response.hookSpecificOutput;
  const output = specific && typeof specific === "object" && !Array.isArray(specific) ? specific as Record<string, unknown> : {};
  const value = [output.additionalContext, response.additionalContext].find((item) => typeof item === "string") as string | undefined;
  // Control characters could hide text from the user or the transcript.
  return value?.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim() || undefined;
}

function boundedContext(text: string): string {
  return text.length <= MAX_HOOK_CONTEXT ? text : text.slice(0, MAX_HOOK_CONTEXT - CONTEXT_CUT.length) + CONTEXT_CUT;
}

/** Denial reason from a Claude Code hook response, or undefined when it allows the action. */
function claudeHookDenial(response: Record<string, unknown>): string | undefined {
  const specific = response.hookSpecificOutput;
  const output = specific && typeof specific === "object" && !Array.isArray(specific) ? specific as Record<string, unknown> : {};
  const reason = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && Boolean(value.trim()))?.trim().slice(0, 4096);
  if (output.permissionDecision === "deny") return reason(output.permissionDecisionReason, response.reason, response.stopReason) ?? "Hook denied";
  if (output.permissionDecision === "ask") return reason(output.permissionDecisionReason, response.reason, response.stopReason) ?? "Hook requires confirmation";
  const decision = output.decision && typeof output.decision === "object" ? (output.decision as Record<string, unknown>).behavior : undefined;
  if (decision === "deny") return reason((output.decision as Record<string, unknown>).message, response.reason) ?? "Hook denied";
  if (decision === "ask") return reason((output.decision as Record<string, unknown>).message, response.reason) ?? "Hook requires confirmation";
  if (response.decision === "block") return reason(response.reason) ?? "Hook denied";
  if (response.continue === false) return reason(response.stopReason, response.reason) ?? "Hook stopped the run";
  return undefined;
}

const CLAUDE_TOOL_NAMES: Record<string, string> = {
  bash: "Bash", readFile: "Read", writeFile: "Write", editFile: "Edit", applyPatch: "Edit", grep: "Grep", glob: "Glob",
  listFiles: "LS", task: "Agent",
};

/** Claude Code hook input fields alongside Penguin's `{ event, data }`. */
function claudeHookInput(claudeEvent: string, data: unknown, cwd: string): Record<string, unknown> {
  const fields = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const toolName = extractToolName(data);
  const args = fields.args && typeof fields.args === "object" && !Array.isArray(fields.args) ? fields.args as Record<string, unknown> : undefined;
  return {
    hook_event_name: claudeEvent, cwd,
    ...(toolName ? { tool_name: CLAUDE_TOOL_NAMES[toolName] ?? toolName } : {}),
    ...(args ? { tool_input: { ...args, ...(typeof args.path === "string" && args.file_path === undefined ? { file_path: args.path } : {}) } } : {}),
    ...(fields.result !== undefined ? { tool_response: fields.result } : {}),
    ...(typeof fields.agent === "string" ? { agent_type: fields.agent } : {}),
  };
}
