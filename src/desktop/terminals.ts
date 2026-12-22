// Terminals: the user's own shell in the chat's folder, like a terminal in an editor. Not the agent's shell and not
// sandboxed. node-pty is a native module that loads lazily: without it (an npm install that could not build it) the
// routes answer terminal_unavailable. Output is streamed as NDJSON; the last 256 KiB are kept for a reload.
// See .local/planning/0.6.0-stage-d-contract.md (section 1).
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

import { RequestError } from "./request.js";

export const TERMINAL_LIMITS = Object.freeze({
  terminals: 8,
  replayBytes: 256 * 1024,
  inputBytes: 64 * 1024,
  cols: { min: 2, max: 500 },
  rows: { min: 1, max: 200 },
  killGraceMs: 2000,
});

/** The part of node-pty this module uses. */
interface Pty {
  pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
type Spawn = (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string;
  env: Record<string, string> }) => Pty;

export interface TerminalInfo {
  id: string;
  projectId: string;
  sessionId: string | null;
  cwd: string;
  shell: string;
  title: string;
  createdAt: string;
  exited: boolean;
  exitCode?: number | null;
}

export type TerminalEvent = { type: "replay" | "output"; data: string } | { type: "exit"; exitCode: number | null; signal: number | null }
  | { type: "replaced" | "closed" };

interface Terminal {
  info: TerminalInfo;
  pty: Pty;
  replay: string[];
  replayBytes: number;
  listener?: (event: TerminalEvent) => void;
}

/** Penguin's own variables never reach the user's shell. */
const HIDDEN_ENV = /^(?:ELECTRON_|PENGUIN_DESKTOP_|CHROME_|GOOGLE_CHROME_)|^(?:NODE_OPTIONS|NODE_CHANNEL_FD|ELECTRON_RUN_AS_NODE)$/;

export function terminalEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) if (value !== undefined && !HIDDEN_ENV.test(key)) env[key] = value;
  return { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "CodePenguin" };
}

function size(value: unknown, { min, max }: { min: number; max: number }, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RequestError(400, `${name} must be a whole number from ${min} to ${max}.`, "invalid_parameter", { parameter: name });
  }
  return value;
}

export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  private spawn?: Promise<Spawn | undefined>;

  constructor(private readonly options: { env?: NodeJS.ProcessEnv; loadPty?: () => Promise<Spawn | undefined> } = {}) {}

  private pty(): Promise<Spawn | undefined> {
    this.spawn ??= (this.options.loadPty ?? (async () => {
      try {
        const module = await import("node-pty") as unknown as { spawn?: Spawn; default?: { spawn?: Spawn } };
        return module.spawn ?? module.default?.spawn;
      } catch { return undefined; }
    }))();
    return this.spawn;
  }

  list(projectId: string): TerminalInfo[] {
    return [...this.terminals.values()].filter(({ info }) => info.projectId === projectId).map(({ info }) => ({ ...info }));
  }

  async create(input: { projectId: string; sessionId: string | null; cwd: string; cols: unknown; rows: unknown }): Promise<TerminalInfo> {
    const cols = size(input.cols, TERMINAL_LIMITS.cols, "cols");
    const rows = size(input.rows, TERMINAL_LIMITS.rows, "rows");
    if (this.terminals.size >= TERMINAL_LIMITS.terminals) {
      throw new RequestError(409, `At most ${TERMINAL_LIMITS.terminals} terminals can be open. Close one first.`, "too_many_terminals");
    }
    const folder = await stat(input.cwd).catch(() => undefined);
    if (!folder?.isDirectory()) throw new RequestError(409, "The chat's folder no longer exists.", "workspace_changed");
    const spawn = await this.pty();
    if (!spawn) throw new RequestError(503, "Terminal is not available in this installation.", "terminal_unavailable");
    const env = terminalEnvironment(this.options.env ?? process.env);
    const shell = env.SHELL && env.SHELL.startsWith("/") ? env.SHELL : "/bin/bash";
    let pty: Pty;
    try { pty = spawn(shell, ["-l"], { name: "xterm-256color", cols, rows, cwd: input.cwd, env }); }
    catch { throw new RequestError(500, "The shell could not be started.", "terminal_failed"); }
    const id = randomUUID();
    const terminal: Terminal = {
      info: { id, projectId: input.projectId, sessionId: input.sessionId, cwd: input.cwd, shell,
        title: shell.slice(shell.lastIndexOf("/") + 1), createdAt: new Date().toISOString(), exited: false },
      pty, replay: [], replayBytes: 0,
    };
    pty.onData((data) => {
      terminal.replay.push(data);
      terminal.replayBytes += Buffer.byteLength(data);
      while (terminal.replayBytes > TERMINAL_LIMITS.replayBytes && terminal.replay.length > 1) {
        terminal.replayBytes -= Buffer.byteLength(terminal.replay.shift()!);
      }
      terminal.listener?.({ type: "output", data });
    });
    pty.onExit(({ exitCode, signal }) => {
      terminal.info.exited = true;
      terminal.info.exitCode = exitCode;
      terminal.listener?.({ type: "exit", exitCode: exitCode ?? null, signal: signal || null });
      terminal.listener = undefined;
    });
    this.terminals.set(id, terminal);
    return { ...terminal.info };
  }

  /** Throws not_found for an unknown or closed terminal. */
  info(id: string): TerminalInfo {
    return { ...this.get(id).info };
  }

  private get(id: string): Terminal {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new RequestError(404, "This terminal is closed.", "not_found");
    return terminal;
  }

  /**
   * Follow a terminal: the replay first, then live output until it exits. A newer follower replaces this one.
   * Returns a function that stops following.
   */
  attach(id: string, listener: (event: TerminalEvent) => void): () => void {
    const terminal = this.get(id);
    terminal.listener?.({ type: "replaced" });
    listener({ type: "replay", data: terminal.replay.join("") });
    if (terminal.info.exited) {
      listener({ type: "exit", exitCode: terminal.info.exitCode ?? null, signal: null });
      return () => undefined;
    }
    terminal.listener = listener;
    return () => { if (terminal.listener === listener) terminal.listener = undefined; };
  }

  input(id: string, data: unknown): void {
    const terminal = this.get(id);
    if (typeof data !== "string" || Buffer.byteLength(data) > TERMINAL_LIMITS.inputBytes) {
      throw new RequestError(400, "Send up to 64 KiB of text.", "invalid_parameter", { parameter: "data" });
    }
    if (!terminal.info.exited) terminal.pty.write(data);
  }

  resize(id: string, cols: unknown, rows: unknown): void {
    const terminal = this.get(id);
    const width = size(cols, TERMINAL_LIMITS.cols, "cols");
    const height = size(rows, TERMINAL_LIMITS.rows, "rows");
    if (!terminal.info.exited) terminal.pty.resize(width, height);
  }

  /**
   * Hang up the shell, then kill its process group if it is still there. The shell passes the hang-up on to its jobs, and
   * the kernel to the foreground job when the shell ends; a job started with nohup survives, as in any terminal.
   */
  close(id: string): void {
    const terminal = this.get(id);
    this.terminals.delete(id);
    terminal.listener?.({ type: "closed" });
    terminal.listener = undefined;
    if (terminal.info.exited) return;
    const signal = (name: NodeJS.Signals) => {
      try { process.kill(-terminal.pty.pid, name); } catch { try { terminal.pty.kill(name); } catch { /* gone */ } }
    };
    signal("SIGHUP");
    const timer = setTimeout(() => { if (!terminal.info.exited) signal("SIGKILL"); }, TERMINAL_LIMITS.killGraceMs);
    timer.unref();
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) this.close(id);
  }
}
