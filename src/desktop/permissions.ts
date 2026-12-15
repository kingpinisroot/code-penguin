// PENGUIN: one permission preset model shared by the desktop server and the
// renderer. A preset is UI shorthand for an approval mode plus a shell
// isolation mode; the resolved values are what a run actually receives.

import type { RuntimePolicy } from "../runtime/agent.js";

export const PERMISSION_PRESETS = ["read-only", "workspace-write", "full-access", "custom"] as const;
export type PermissionPreset = typeof PERMISSION_PRESETS[number];
export type ApprovalMode = "default" | "plan" | "accept-edits" | "bypass";
export type ShellMode = "off" | "read-only" | "workspace-write";

export interface PermissionResolution {
  preset: PermissionPreset;
  approval: ApprovalMode | undefined;
  shell: ShellMode;
}

export function isPermissionPreset(value: unknown): value is PermissionPreset {
  return typeof value === "string" && PERMISSION_PRESETS.some((preset) => preset === value);
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === "default" || value === "plan" || value === "accept-edits" || value === "bypass";
}

export function isShellMode(value: unknown): value is ShellMode {
  return value === "off" || value === "read-only" || value === "workspace-write";
}

/**
 * Label the saved configuration when no preset was chosen explicitly. This is
 * presentation only: it never changes what a run uses.
 */
export function derivePermissionPreset(approval?: string, sandbox?: string): PermissionPreset {
  if (approval === "plan") return "read-only";
  if (approval === "bypass") {
    if (sandbox === "off") return "full-access";
    if (sandbox === "read-only") return "read-only";
    if (sandbox === "workspace-write") return "workspace-write";
  }
  if (approval === "accept-edits" && (sandbox ?? "workspace-write") === "workspace-write") return "workspace-write";
  return "custom";
}

/**
 * Resolve a preset into the values a run receives.
 *
 * The three explicit presets always bypass approval prompts: the OS sandbox is
 * the boundary. Read Only cannot write because its shell is read-only,
 * Workspace Write can do anything inside the workspace because its shell is
 * workspace-scoped, and Full Access removes the shell boundary entirely. This
 * keeps the label and the effective permissions in agreement.
 */
export function resolvePermissionPreset(
  preset: PermissionPreset,
  fallback: { approval?: ApprovalMode; shell?: ShellMode } = {},
): PermissionResolution {
  switch (preset) {
    case "read-only":
      return { preset, approval: "bypass", shell: "read-only" };
    case "workspace-write":
      return { preset, approval: "bypass", shell: "workspace-write" };
    case "full-access":
      return { preset, approval: "bypass", shell: "off" };
    default:
      return { preset, approval: fallback.approval, shell: fallback.shell ?? "workspace-write" };
  }
}

/** What a preset actually grants once resolved, including the runtime policy. */
export interface EffectiveAccess {
  preset: PermissionPreset;
  policy: RuntimePolicy;
  approval: ApprovalMode | undefined;
  shell: ShellMode;
  isFullAccess: boolean;
}

/**
 * Resolve a preset into its effective access. A `custom` preset whose shell
 * fallback is `off` is Full Access, exactly like the explicit preset.
 */
export function resolveEffectiveAccess(
  preset: PermissionPreset,
  fallback: { approval?: ApprovalMode; shell?: ShellMode } = {},
): EffectiveAccess {
  const resolved = resolvePermissionPreset(preset, fallback);
  const policy: RuntimePolicy = resolved.shell === "off" ? "full-access" : resolved.shell;
  return { ...resolved, policy, isFullAccess: policy === "full-access" };
}

/**
 * Whether moving to `next` access removes the sandbox and so needs an explicit
 * confirmation. Staying on Full Access needs none, except across a runtime
 * handoff, which always confirms it for the new runtime.
 */
export function requiresFullAccessConfirmation(
  next: Pick<EffectiveAccess, "isFullAccess">,
  previous: Pick<EffectiveAccess, "isFullAccess"> | undefined,
  handoff = false,
): boolean {
  if (!next.isFullAccess) return false;
  if (handoff) return true;
  return !previous?.isFullAccess;
}
