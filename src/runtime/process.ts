// The process of a runtime CLI. An installed CLI can be a wrapper script that
// starts the real program and does not pass signals on, so every CLI runs in its
// own process group and is signalled as a group.
import { spawn } from "node:child_process";
import { signalProcessGroup } from "../util/processGroup.js";

/** Time between asking a CLI to end and ending it. */
const STOP_GRACE_MS = 1500;

const running = new Set<(signal: NodeJS.Signals) => void>();
// Ctrl+C in a terminal reaches only the app's own group. On normal Node exit, send SIGTERM to
// active CLI groups (CLIs that ignore SIGTERM cannot be awaited during synchronous exit).
const endAll = () => { for (const signal of running) signal("SIGTERM"); };

export function runtimeProcess(command: string, args: string[], options: { cwd: string; env: Record<string, string> }) {
  const child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  let ended = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const signal = (name: NodeJS.Signals) => { if (!ended) signalProcessGroup(child, name); };
  if (!running.size) process.once("exit", endAll);
  running.add(signal);
  // "close" comes once nobody holds the pipes, so also after a CLI that outlives its wrapper.
  const exited = new Promise<void>((resolve) => child.once("close", () => {
    ended = true;
    if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
    running.delete(signal);
    if (!running.size) process.off("exit", endAll);
    resolve();
  }));
  return {
    child, exited, signal,
    /** End the whole group, first politely. Does nothing once the CLI has ended by itself. */
    stop() {
      if (ended) return;
      signal("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          signal("SIGKILL");
        }, STOP_GRACE_MS);
        killTimer.unref();
      }
    },
  };
}
