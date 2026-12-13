import type { Subprocess } from "bun";
import { runStartOutcome, type RunStartResult, type TuiResponse } from "./protocol";
import { sanitizeTerminalValue } from "./terminalText";

type Listener = (message: TuiResponse) => void;
type Pending = { type: string; resolve: (value: any) => void; reject: (error: Error) => void };

export class BackendBridge {
  private readonly child: Subprocess<"pipe", "pipe", "inherit">;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<Listener>();
  private nextId = 0;
  private stopped = false;
  private activeRunId?: string;

  constructor() {
    const entry = process.env.PENGUIN_BACKEND_ENTRY;
    if (!entry) throw new Error("PENGUIN_BACKEND_ENTRY is missing; start the TUI with penguin tui.");
    this.child = Bun.spawn(["node", entry, "tui-backend"], {
      cwd: process.cwd(),
      env: process.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    void this.readOutput();
    void this.child.exited.then((code) => this.failAll(new Error("Agent backend exited with code " + code + ".")));
  }

  onMessage(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  request<T = unknown>(type: string, payload?: Record<string, unknown>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error("Agent backend is closed."));
    const id = "req-" + (++this.nextId) + "-" + crypto.randomUUID().slice(0, 8);
    const request = JSON.stringify({ id, type, payload });
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { type, resolve, reject });
      try {
        this.child.stdin.write(request + "\n");
        Promise.resolve(this.child.stdin.flush()).catch((error) => {
          this.pending.delete(id);
          reject(error);
        });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async abortRun(): Promise<void> {
    if (this.activeRunId) await this.request("abortRun", { runId: this.activeRunId });
  }

  async close() {
    this.stopped = true;
    try { await this.child.stdin.end(); } catch {}
    await this.child.exited;
  }

  private async readOutput() {
    const reader = this.child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const end = buffer.indexOf("\n");
          if (end < 0) break;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!line) continue;
          // Backend messages carry model, tool and workspace text that the
          // renderer draws into the terminal; strip control sequences once here.
          this.receive(sanitizeTerminalValue(JSON.parse(line)) as TuiResponse);
        }
      }
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private receive(message: TuiResponse) {
    if (message.id) {
      const request = this.pending.get(message.id);
      if (request) {
        this.pending.delete(message.id);
        if (message.type === "error") request.reject(new Error(message.error ?? "Backend request failed."));
        else {
          if (request.type === "startRun") {
            const started = message.data as RunStartResult;
            if (runStartOutcome(started) === "started") this.activeRunId = started.runId;
          }
          request.resolve(message.data);
        }
      }
    }
    if (message.event === "runFinished" && (message.data as { runId?: string })?.runId === this.activeRunId) {
      this.activeRunId = undefined;
    }
    for (const listener of this.listeners) listener(message);
  }

  private failAll(error: Error) {
    if (this.stopped) return;
    this.stopped = true;
    this.activeRunId = undefined;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    for (const listener of this.listeners) listener({ type: "event", event: "backendClosed", data: error.message });
  }
}
