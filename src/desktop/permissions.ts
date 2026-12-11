// PENGUIN: one permission preset model shared by the desktop server and the
// renderer. A preset is UI shorthand for an approval mode plus a shell
// isolation mode; the resolved values are what a run actually receives.

export const PERMISSION_PRESETS = ["read-only", "workspace-write", "full-access", "custom"] as const;
export type PermissionPreset = typeof PERMISSION_PRESETS[number];
export type ApprovalMode = "default" | "plan" | "accept-edits" | "bypass";
export type ShellMode = "off" | "read-only" | "workspace-write";

export function isPermissionPreset(value: unknown): value is PermissionPreset {
  return typeof value === "string" && PERMISSION_PRESETS.some((preset) => preset === value);
}

/**
 * Label the saved configuration when no preset was chosen explicitly. This is
 * presentation only: it never changes what a run uses.
 */
export function derivePermissionPreset(approval?: string, sandbox?: string): PermissionPreset {
  if (approval === "plan") return "read-only";
  if (approval === "accept-edits" && (sandbox ?? "workspace-write") === "workspace-write") return "workspace-write";
  if (approval === "bypass") return "full-access";
  return "custom";
}

/** Approval mode requested by a preset, if the preset pins one. */
export function presetApproval(preset: PermissionPreset): ApprovalMode | undefined {
  switch (preset) {
    case "read-only": return "plan";
    case "workspace-write": return "accept-edits";
    case "full-access": return "bypass";
    default: return undefined;
  }
}

/** Shell isolation requested by a preset, if the preset pins one. */
export function presetSandbox(preset: PermissionPreset): ShellMode | undefined {
  switch (preset) {
    case "read-only": return "read-only";
    case "workspace-write": return "workspace-write";
    default: return undefined;
  }
}
