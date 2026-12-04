// PENGUIN: Permission engine - evaluates tool calls against rules (M3).
import type { PermissionDecision, PermissionRule } from "./index.js";

export class PermissionEngine {
  private rules: PermissionRule[];

  constructor(rules: PermissionRule[] = []) {
    this.rules = rules;
  }

  evaluate(rule: PermissionRule, tool: string, _context: unknown): PermissionDecision {
    if (rule.tool === "*" || rule.tool === tool) {
      if (rule.pattern && typeof _context === "string") {
        try {
          const re = new RegExp(rule.pattern);
          if (!re.test(_context)) return "ask";
        } catch {
          // invalid regex → fall through to ask
        }
      }
      return rule.decision;
    }
    return "ask";
  }

  classifyBashCommand(command: string): "safe" | "ask" | "deny" {
    const denyPatterns = [
      /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)?\//,
      /\brm\s+-rf\s+\//,
      /\bdd\s+.*of=\/dev\//,
      /\bmkfs\b/,
      /\bsudo\b/,
      /\bchmod\s+777\s+\//,
      /\bchown\b.*\//,
      /\bshutdown\b/,
      /\breboot\b/,
      /\bhalt\b/,
      /\bpoweroff\b/,
      />\s*\/dev\/sd[a-z]/,
    ];
    for (const p of denyPatterns) {
      if (p.test(command)) return "deny";
    }
    const safePatterns = [
      /^(ls|cat|head|tail|wc|echo|pwd|date|whoami|id|uname)\b/,
      /^(git status|git log|git diff|git branch)\b/,
      /^(node --version|npm --version|pnpm --version)\b/,
    ];
    for (const p of safePatterns) {
      if (p.test(command.trim())) return "safe";
    }
    return "ask";
  }

  defaultDecision(rules: PermissionRule[], tool: string): PermissionDecision {
    for (const r of rules) {
      if (r.tool === tool || r.tool === "*") {
        return r.decision;
      }
    }
    return "ask";
  }

  checkTool(tool: string, context?: unknown): PermissionDecision {
    for (const rule of this.rules) {
      const decision = this.evaluate(rule, tool, context);
      if (decision !== "ask" || rule.tool === tool) {
        return decision;
      }
    }
    return this.defaultDecision(this.rules, tool);
  }
}
