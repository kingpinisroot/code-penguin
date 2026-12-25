import type { ChildProcess } from "node:child_process";

/**
 * Signal a child started with `detached` together with everything it started
 * in its process group. Windows has no groups; there only the child ends.
 */
export function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* Process already exited. */ }
  }
}
