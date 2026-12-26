// PENGUIN: the settings of a project that only take something away from an agent.
import type { PenguinConfig, PermissionsConfig, SandboxConfig } from "./types.js";
import { isPlainObject } from "./validate.js";

/** A project can tighten the sandbox, never open it. */
export function tightenSandbox(sandbox: SandboxConfig | undefined, project: SandboxConfig): SandboxConfig {
  return {
    ...sandbox,
    ...(project.mode === "read-only" ? { mode: "read-only" } : {}),
    ...(project.network === "blocked" ? { network: "blocked" } : {}),
    denyPaths: [...new Set([...(sandbox?.denyPaths ?? []), ...(project.denyPaths ?? [])])],
  };
}

const STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const;

/** The first matching rule decides, so the project's own restrictions come before the user's rules. */
function tightenPermissions(permissions: PermissionsConfig | undefined, project: PermissionsConfig): PermissionsConfig {
  const fallback = permissions?.default ?? "ask";
  return {
    ...permissions,
    ...(project.mode === "plan" ? { mode: "plan" } : {}),
    default: project.default && STRICTNESS[project.default] > STRICTNESS[fallback] ? project.default : fallback,
    rules: [...(project.rules ?? []), ...(permissions?.rules ?? [])],
  };
}

const list = <T>(value: T[] | undefined, valid: (item: T) => boolean): T[] => Array.isArray(value) ? value.filter(valid) : [];

function permissionLimits(permissions: PermissionsConfig | undefined): PermissionsConfig | undefined {
  if (!isPlainObject(permissions)) return undefined;
  const { mode, default: fallback, rules } = permissions as PermissionsConfig;
  return {
    ...(mode === "plan" ? { mode } : {}),
    ...(fallback === "ask" || fallback === "deny" ? { default: fallback } : {}),
    rules: list(rules, (rule) => isPlainObject(rule) && typeof rule.tool === "string" && (rule.decision === "ask" || rule.decision === "deny") &&
      (rule.pattern === undefined || typeof rule.pattern === "string")),
  };
}

/** The restrictions in a project's settings file, as `limitProject` applies them. Anything invalid is left out. */
export function limitsOf({ sandbox, permissions, profiles }: Partial<PenguinConfig>): Partial<PenguinConfig> {
  const own = permissionLimits(permissions);
  return {
    ...(isPlainObject(sandbox) ? { sandbox: {
      ...(sandbox.mode === "read-only" ? { mode: "read-only" as const } : {}),
      ...(sandbox.network === "blocked" ? { network: "blocked" as const } : {}),
      denyPaths: list(sandbox.denyPaths as string[] | undefined, (item) => typeof item === "string"),
    } } : {}),
    ...(own ? { permissions: own } : {}),
    ...(isPlainObject(profiles) ? { profiles: Object.fromEntries(Object.entries(profiles as NonNullable<PenguinConfig["profiles"]>)
      .map(([name, profile]) => {
        const limits = permissionLimits(isPlainObject(profile) ? profile.permissions as PermissionsConfig : undefined);
        return [name, limits ? { permissions: limits } : {}];
      })) } : {}),
  };
}

/** Apply the restrictions `limitsOf` found, for the time the project's trust is on hold (trust-review.ts). */
export function limitProject(config: PenguinConfig, project: Partial<PenguinConfig>, profile?: string): PenguinConfig {
  const selected = profile && Object.hasOwn(project.profiles ?? {}, profile) ? project.profiles![profile].permissions : undefined;
  let { sandbox, permissions } = config;
  if (project.sandbox) sandbox = tightenSandbox(sandbox, project.sandbox);
  for (const own of [project.permissions, selected]) if (own) permissions = tightenPermissions(permissions, own);
  return { ...config, ...(sandbox ? { sandbox } : {}), ...(permissions ? { permissions } : {}) };
}
