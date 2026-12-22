// Reveal/open for workspace files, run in the Electron main process. The
// renderer sends only { projectId, path, session? }; the desktop server's resolver
// applies the workbench path rules and returns the real location.
import { RequestError } from "./request.js";

export type FileAction = "reveal" | "open";
export type FileActionResult = { ok: true } | { ok: false; code: string; error: string };

export interface FileActionHost {
  resolve(action: FileAction, request: unknown): Promise<{ absolute: string; type: "file" | "directory" }>;
  /** Show the entry in the system file manager. */
  reveal(absolute: string): void | Promise<void>;
  /** Open the file with its default application; resolves to an error string on failure (Electron shell.openPath). */
  open(absolute: string): Promise<string>;
}

/** Run a validated file action. Never throws; errors carry a stable code and no absolute path. */
export async function performFileAction(host: FileActionHost, action: unknown, request: unknown): Promise<FileActionResult> {
  if (action !== "reveal" && action !== "open") return { ok: false, code: "invalid_parameter", error: "Unknown file action." };
  let target: { absolute: string; type: "file" | "directory" };
  try {
    target = await host.resolve(action, request);
  } catch (error) {
    if (error instanceof RequestError) return { ok: false, code: error.code ?? "invalid_parameter", error: error.message };
    return { ok: false, code: "action_failed", error: "The file could not be checked." };
  }
  try {
    if (action === "reveal") await host.reveal(target.absolute);
    else if (await host.open(target.absolute)) return { ok: false, code: "action_failed", error: "No application could open this file." };
    return { ok: true };
  } catch {
    return { ok: false, code: "action_failed", error: "The system could not complete this action." };
  }
}
