// PENGUIN: Terminal UI renderer with ANSI diffs, spinners, timestamps.
import { Ui, UiEvent } from "./index.js";
import { stderr, stdout } from "node:process";
import { sanitizeTerminalText } from "./terminalText.js";

const SPINNERS = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
let spinIndex = 0;

export class TTYUI implements Ui {
  private lastEvent?: string;
  private lastSpinTime = 0;
  /** Helper calls seen so far, by helper name. */
  private helpers = new Map<string, string[]>();
  constructor(
    private out: NodeJS.WritableStream = stdout,
    private err: NodeJS.WritableStream = stderr,
  ) {}

  async onEvent(ev: UiEvent): Promise<void> {
    const now = Date.now();
    // Lines of helpers that work side by side are interleaved, so each names its helper.
    const ts = new Date(now).toISOString() + (ev.agent ? ` [${this.helperLabel(ev.agent)}]` : "");
    // Status and tool output belong on stderr. stdout is reserved for the one
    // final answer so `penguin run ... | jq` and normal shell pipelines remain
    // usable even when a TTY is present. Event text comes from the model,
    // tools, MCP servers and the workspace, so every line is sanitized; this
    // renderer adds no escape sequences of its own here.
    const out = (s: string) => this.err.write(sanitizeTerminalText(s));
    const err = out;

    switch (ev.type) {
      case "log":
        out(`${ts} ${typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data ?? "")}\n`);
        break;
      case "tool_start": {
        const d = ev.data as { name?: string } | undefined;
        out(`\n${ts} 🔧 ${d?.name ?? "tool"}\n`);
        break;
      }
      case "tool_end": {
        const t = ev.data as { tool: string; result: unknown };
        err(`\n${ts} ✅ ${t.tool}\n`);
        if (t.result !== undefined && t.result !== null) {
          // Sanitize before truncating so the cut cannot split a sequence.
          const pretty = sanitizeTerminalText(typeof t.result === "string" ? t.result : JSON.stringify(t.result, null, 2));
          err(pretty.length > 4000 ? pretty.slice(0, 4000) + "\n... (truncated)\n" : pretty + "\n");
        }
        break;
      }
      case "tool_error": {
        const t = ev.data as { tool: string; error: unknown };
        err(`\n${ts} ❌ ${t.tool}: ${t.error}\n`);
        break;
      }
      case "agent_thought":
        out(`\n${ts} 🤔 ${typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data ?? "")}\n`);
        break;
      case "diff": {
        const d = ev.data as { before?: string; after?: string; path?: string };
        if (d.path) out(`${ts} 📝 ${d.path}\n`);
        if (d.before) {
          for (const line of d.before.split("\n")) {
            out(`  ${line}\n`);
          }
        }
        if (d.after) {
          for (const line of d.after.split("\n")) {
            out(`+ ${line}\n`);
          }
        }
        break;
      }
      case "spin":
        if (now - this.lastSpinTime > 80) {
          spinIndex = (spinIndex + 1) % SPINNERS.length;
          this.lastSpinTime = now;
          // The carriage return is the renderer's own; the label is untrusted.
          const label = sanitizeTerminalText(typeof ev.data === "string" ? ev.data : "").replace(/\n/g, " ");
          this.err.write(`\r${SPINNERS[spinIndex]} ${label}`);
        }
        break;
      case "context": {
        const d = ev.data as { kind?: string; message?: string } | undefined;
        out(`${ts} ⓘ ${d?.message ?? d?.kind ?? "context updated"}\n`);
        break;
      }
      case "turn_limit": {
        const d = ev.data as { action?: string; turns?: number; maxTurns?: number } | undefined;
        out(d?.action === "continued"
          ? `${ts} ⓘ turn limit reached after ${d.turns} turns; continuing automatically (limit now ${d.maxTurns})\n`
          : `${ts} ⓘ turn limit reached after ${d?.turns ?? "?"} turns\n`);
        break;
      }
      case "stop": {
        const d = ev.data as { reason?: string } | undefined;
        out(`${ts} 🛑 ${d?.reason ?? "stopped"}\n`);
        break;
      }
      default:
        out(`${ts} ${JSON.stringify(ev)}\n`);
    }
    this.lastEvent = ev.type;
  }

  /** The helper's name, with a number from the second call of that name on. */
  private helperLabel({ id, name }: NonNullable<UiEvent["agent"]>): string {
    const calls = this.helpers.get(name) ?? [];
    if (!calls.includes(id)) this.helpers.set(name, calls.concat(id));
    const number = calls.concat(id).indexOf(id) + 1;
    return name.replace(/\s+/g, " ") + (number > 1 ? ` ${number}` : "");
  }

  async renderDiff(before: string, after: string, path?: string): Promise<string> {
    const linesBefore = before.split("\n");
    const linesAfter = after.split("\n");
    let output = "";
    // Only the colors are trusted; file names and contents are sanitized.
    if (path) output += `\x1b[1m\x1b[34m${sanitizeTerminalText(path).replace(/\n/g, " ")}\x1b[0m\n`;
    for (const b of linesBefore) output += `\x1b[90m  ${sanitizeTerminalText(b)}\x1b[0m\n`;
    for (const a of linesAfter) output += `\x1b[32m+ ${sanitizeTerminalText(a)}\x1b[0m\n`;
    return output;
  }
}
