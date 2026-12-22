// Desktop actions on a workspace file, shared by the workbench viewer's
// buttons and the context menus.
import type { WorkspaceFileRequest } from "./ipc-types.js";

export type Notice = (message: string, kind?: "success" | "info" | "warning") => void;

export interface FileAction {
  id: "reveal" | "open" | "copy";
  label: string;
  run(path: string): Promise<void>;
}

/** Returns the actions this window supports, in display order. */
export function workspaceFileActions({ notice, context }: {
  notice: Notice;
  context(): Omit<WorkspaceFileRequest, "path">;
}): () => FileAction[] {
  return () => {
    const desktop = window.penguinDesktop;
    const actions: FileAction[] = [];
    const bridge = (id: "reveal" | "open", method: "revealFile" | "openFile", label: string) => {
      if (desktop?.workbench?.[method]) actions.push({ id, label, async run(path) {
        const result = await desktop.workbench[method]({ ...context(), path });
        if (!result.ok) notice(result.error);
      } });
    };
    bridge("reveal", "revealFile", "Reveal");
    bridge("open", "openFile", "Open externally");
    if (desktop?.copyCode || navigator.clipboard?.writeText) actions.push({ id: "copy", label: "Copy path", async run(path) {
      try {
        if (desktop?.copyCode) await desktop.copyCode(path);
        else await navigator.clipboard.writeText(path);
        notice("Workspace-relative path copied.", "success");
      } catch { notice("Could not copy the path."); }
    } });
    return actions;
  };
}
