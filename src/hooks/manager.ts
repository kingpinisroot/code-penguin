// PENGUIN: Hook manager - lifecycle hooks for agent events (M3).
import { spawn } from "child_process";
import type { HookEvent, HookDef } from "./index.js";

export interface HookResult {
  allowed: boolean;
  transformedData?: unknown;
  error?: string;
}

export class HookManager {
  private hooks: Map<HookEvent, HookDef[]> = new Map();

  async loadHooks(configHooks: HookDef[]): Promise<void> {
    this.hooks.clear();
    for (const h of configHooks) {
      const existing = this.hooks.get(h.event) ?? [];
      existing.push(h);
      this.hooks.set(h.event, existing);
    }
  }

  async run(event: HookEvent, data: unknown): Promise<HookResult> {
    const eventHooks = this.hooks.get(event) ?? [];
    if (eventHooks.length === 0) {
      return { allowed: true, transformedData: data };
    }

    let currentData = data;

    for (const hook of eventHooks) {
      // If matcher is specified, only run on matching data
      if (hook.matcher && typeof currentData === "object" && currentData !== null) {
        const dataStr = JSON.stringify(currentData);
        try {
          const re = new RegExp(hook.matcher);
          if (!re.test(dataStr)) continue;
        } catch {
          continue;
        }
      }

      const result = await this.executeHook(hook, event, currentData);
      if (!result.allowed) {
        return result;
      }
      if (result.transformedData !== undefined) {
        currentData = result.transformedData;
      }
    }

    return { allowed: true, transformedData: currentData };
  }

  private executeHook(hook: HookDef, event: HookEvent, data: unknown): Promise<HookResult> {
    return new Promise((resolve) => {
      const timeout = hook.timeoutMs ?? 5000;
      const child = spawn("sh", ["-c", hook.command], {
        stdio: ["pipe", "pipe", "pipe"],
        timeout,
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

      // Send event data as JSON to stdin
      const payload = JSON.stringify({ event, data });
      child.stdin.write(payload);
      child.stdin.end();

      child.on("close", (code) => {
        if (code === 0) {
          // Try to parse stdout as JSON for transformed data
          let transformedData = data;
          if (stdout.trim()) {
            try {
              const parsed = JSON.parse(stdout.trim());
              if (parsed.allowed === false) {
                resolve({ allowed: false, error: parsed.error ?? "Hook denied" });
                return;
              }
              if (parsed.data !== undefined) {
                transformedData = parsed.data;
              }
            } catch {
              // Not JSON, pass through original data
            }
          }
          resolve({ allowed: true, transformedData });
        } else {
          resolve({ allowed: false, error: `Hook failed (exit ${code}): ${stderr.trim()}` });
        }
      });

      child.on("error", (err) => {
        resolve({ allowed: false, error: `Hook error: ${err.message}` });
      });
    });
  }

  hasHooks(event: HookEvent): boolean {
    return (this.hooks.get(event)?.length ?? 0) > 0;
  }
}
