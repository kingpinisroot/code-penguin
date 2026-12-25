// What a chat's saved permission preset means for a run in the terminal. The desktop app resolves the
// preset itself (src/desktop/permissions.ts) and hands the run the result.
import type { SandboxMode } from "../config/index.js";
import type { ChatSettings } from "../sessions/index.js";

/** From the least to the most access. */
const ACCESS: readonly SandboxMode[] = ["read-only", "workspace-write", "off"];

const EFFECT = {
  "read-only": "This chat is set to Read Only, so runs in it cannot change files.",
  "workspace-write": "This chat is set to Workspace Write, so runs in it can only change files in the workspace.",
};

/**
 * The sandbox for a chat with this preset. The preset can only narrow what penguin.json and the flags
 * allow: one that is as wide or wider changes nothing, and neither does Full Access or Custom.
 * `notice` tells the user, in one line, that it did narrow the run and where to change that.
 */
export function limitToChat(mode: SandboxMode, preset: ChatSettings["permissionPreset"]): { mode: SandboxMode; notice?: string } {
  if (preset !== "read-only" && preset !== "workspace-write") return { mode };
  if (ACCESS.indexOf(preset) >= ACCESS.indexOf(mode)) return { mode };
  return { mode: preset, notice: `${EFFECT[preset]} Change the chat's permission in the desktop app.` };
}
