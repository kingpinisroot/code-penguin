// PENGUIN: permission engine - evaluates tool calls against ordered rules.
import type { PermissionDecision, PermissionRule } from "./index.js";

const DENY_BASH_PATTERNS: RegExp[] = [
  /\bsudo\b/,
  /\b(?:su|doas)\s+(?:-\s*)?(?:root\b)?/,
  /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:\/|~\/?|\$HOME\/?)(?:\s|$)/,
  /\brm\s+[^;&|]*\s\/(?:\s|$|\*)/,
  /\bdd\b[^;&|]*\bof=\/dev\//,
  /\bmkfs(?:\.[a-z0-9]+)?\b/,
  /\b(?:shutdown|reboot|halt|poweroff)\b/,
  /\bchmod\s+(?:-R\s+)?777\s+\//,
  /\bchown\s+(?:-R\s+)?[^ ]+\s+\//,
  />\s*\/dev\/(?:sd|nvme|vd)/,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,
];

const SAFE_BASH_PATTERNS: RegExp[] = [
  /^(?:ls|head|tail|wc|echo|pwd|date|whoami|id|uname|which|type|file|stat|du|df)\b/,
  /^git\s+(?:status|log|diff|show|branch|rev-parse|ls-files)\b/,
  /^(?:node|npm|pnpm|npx|tsc|eslint|prettier)\s+--?version\b/,
  /^rg\b/,
  /^grep\b/,
];

export class PermissionEngine {
  private readonly rules: PermissionRule[];
  private readonly fallback: PermissionDecision;

  constructor(rules: PermissionRule[] = [], fallback: PermissionDecision = "ask") {
    this.rules = rules;
    this.fallback = fallback;
  }

  evaluate(
    rule: PermissionRule,
    tool: string,
    context: unknown,
  ): PermissionDecision {
    if (rule.tool !== "*" && rule.tool !== tool) return "ask";
    if (!rule.pattern) return rule.decision;
    const subject = permissionSubject(context);
    if (subject === undefined) return "ask";
    try {
      return new RegExp(rule.pattern).test(subject) ? rule.decision : "ask";
    } catch {
      // An invalid security rule must never silently become an allow.
      return "ask";
    }
  }

  classifyBashCommand(command: string): "safe" | "ask" | "deny" {
    for (const pattern of DENY_BASH_PATTERNS) {
      if (pattern.test(command)) return "deny";
    }
    const trimmed = command.trim();
    for (const pattern of SAFE_BASH_PATTERNS) {
      if (pattern.test(trimmed)) return "safe";
    }
    return "ask";
  }

  defaultDecision(rules: PermissionRule[], tool: string): PermissionDecision {
    for (const rule of rules) {
      if (rule.tool === tool || rule.tool === "*") return rule.decision;
    }
    return this.fallback;
  }

  checkTool(tool: string, context?: unknown): PermissionDecision {
    if (tool === "bash") {
      const command =
        typeof context === "string"
          ? context
          : typeof context === "object" && context !== null
            ? String((context as Record<string, unknown>).command ?? "")
            : "";
      if (command && this.classifyBashCommand(command) === "deny") return "deny";
    }

    for (const rule of this.rules) {
      if (rule.tool !== "*" && rule.tool !== tool) continue;
      const decision = this.evaluate(rule, tool, context);
      if (!rule.pattern) return decision;
      if (decision !== "ask") return decision;
    }
    return this.fallback;
  }
}

function permissionSubject(context: unknown): string | undefined {
  if (typeof context === "string") return context;
  if (context === null || typeof context !== "object") return undefined;
  const record = context as Record<string, unknown>;
  if (typeof record.command === "string") return record.command;
  if (typeof record.path === "string") return record.path;
  try {
    return JSON.stringify(context);
  } catch {
    return undefined;
  }
}
