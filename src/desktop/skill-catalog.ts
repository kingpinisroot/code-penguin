// Global skill catalog for the desktop: one entry per skill ID across every
// source, its source metadata, the definitions it hides, and its activation.
// Contract: src/desktop/SKILLS_CONTRACT.md.
import { createHash } from "node:crypto";
import { DEFAULT_CONFIG, type SkillConfig } from "../config/index.js";
import { pluginIconUrl } from "../plugins/index.js";
import type { ResolvedCapability } from "../runtime/capabilities.js";
import type { SkillActivation } from "../skills/activation.js";
import type { CodexSkill, ShadowedSkill, SkillLocation } from "../skills/codex.js";
import { skillIconUrl } from "../skills/icon.js";

export const SKILLS_API_VERSION = 1;
export const SKILL_LIMITS = Object.freeze({
  idChars: 63,
  nameChars: 80,
  descriptionChars: 500,
  instructionChars: 10_000,
  tags: 32,
  tagChars: 50,
  /** Skills the user manages in the desktop profile. */
  userSkills: 200,
});

/**
 * - `builtin`: shipped with Penguin; read-only.
 * - `penguin`: created or imported by the user in the desktop; editable.
 * - `config`: from a `penguin.json` file; edited in that file.
 * - `plugin`: supplied by an installed plugin; follows the plugin.
 * - discovered locations (`project`, `agents`, `codex`, `codex-system`, `system`): read-only.
 */
export type SkillSourceKind = "builtin" | "penguin" | "config" | "plugin" | SkillLocation;

export interface SkillSource { kind: SkillSourceKind; label: string; path?: string; pluginId?: string }

export interface CatalogSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  source: SkillSource;
  /** `global`: one choice for the user profile. `project`: a repository skill, chosen per workspace. */
  scope: "global" | "project";
  /** The saved choice for this skill (global or, for project skills, this workspace). */
  enabled: boolean;
  /** Resolved for the native runtime in the requested project. */
  state: "active" | "disabled" | "untrusted" | "conflict";
  reason?: string;
  toggleable: boolean;
  editable: boolean;
  removable: boolean;
  /** `model`: the agent may load it on its own; `explicit`: only through its slash command. */
  invocation: "model" | "explicit";
  /** sha256 of the definition; send it back with edits. */
  revision: string;
  /** Definitions with the same ID that this entry hides, in precedence order. */
  shadows: SkillSource[];
  /** Other skill IDs with the same display name. */
  sameName?: string[];
  pluginId?: string;
  /** Plugin skills: plugin-relative (served by /api/plugins/icon). Discovered skills: relative to the skill folder (/api/skills/:id/icon). */
  iconPath?: string;
  /** Desktop URL of `iconPath`. */
  iconUrl?: string;
  argumentHint?: string;
}

const LOCATION_LABELS: Record<SkillLocation, string> = {
  project: "Project skills", agents: "~/.agents/skills", codex: "Codex skills", "codex-system": "Codex built-in", system: "/etc/codex/skills",
};

export function skillRevision(skill: Pick<SkillConfig, "name" | "instructions">) {
  return createHash("sha256").update(JSON.stringify([skill.name, skill.instructions])).digest("hex");
}

const BUILTIN = new Map((DEFAULT_CONFIG.skills ?? []).map((skill) => [skill.id, skill]));

/** Whether a configured skill is an unmodified built-in. */
export function isBuiltinSkill(skill: SkillConfig) {
  const builtin = BUILTIN.get(skill.id);
  return Boolean(builtin && builtin.name === skill.name && builtin.instructions === skill.instructions &&
    (builtin.description ?? "") === (skill.description ?? ""));
}

interface SkillPrefs { skills?: SkillConfig[]; skillsMigration?: { version: number } }

/**
 * One-time desktop profile migration. Desktop skills used to replace the
 * whole configured list, so the profile could hold copies of the built-ins.
 * - Unmodified built-in copies are dropped (they come from Penguin again).
 * - Modified copies stay as user skills and hide the built-in.
 * - Skills the profile had disabled, and built-ins it had removed, are
 *   returned so the caller records them as globally disabled first.
 * Pure and idempotent; mutates `prefs`.
 */
export function migrateSkillPreferences(prefs: SkillPrefs) {
  if (prefs.skillsMigration?.version === 1) return { changed: false, disabled: [] as string[] };
  const disabled: string[] = [];
  if (Array.isArray(prefs.skills)) {
    const ids = new Set(prefs.skills.map(({ id }) => id));
    for (const id of BUILTIN.keys()) if (!ids.has(id)) disabled.push(id);
    for (const skill of prefs.skills) if (skill.enabled === false) disabled.push(skill.id);
    prefs.skills = prefs.skills.filter((skill) => !isBuiltinSkill(skill));
    if (!prefs.skills.length) delete prefs.skills;
  }
  prefs.skillsMigration = { version: 1 };
  return { changed: true, disabled: [...new Set(disabled)] };
}

/**
 * The effective configured skills for a desktop run: the user's desktop
 * skills hide configured or built-in skills with the same ID, and each
 * skill's `enabled` comes from the global choice when one is saved.
 */
export function desktopSkills(configured: readonly SkillConfig[] = [], user: readonly SkillConfig[] = [], activation?: SkillActivation): SkillConfig[] {
  const mine = new Map(user.map((skill) => [skill.id, skill]));
  const merged = [...configured.map((skill) => mine.get(skill.id) ?? skill),
    ...user.filter(({ id }) => !configured.some((skill) => skill.id === id))];
  return merged.map((skill) => {
    const choice = activation?.skills[`skill:${skill.id}`];
    return choice ? { ...skill, enabled: choice.enabled } : skill;
  });
}

export interface CatalogInput {
  /** Configured skills before desktop skills were merged (built-ins or penguin.json). */
  configured: readonly SkillConfig[];
  user: readonly SkillConfig[];
  plugins: ReadonlyArray<{ skill: SkillConfig; pluginId: string; pluginName: string; active: boolean; iconPath?: string }>;
  discovered: readonly CodexSkill[];
  shadowed: readonly ShadowedSkill[];
  activation: SkillActivation;
  /** Workspace choices for project-scoped skills. */
  projectChoices: Readonly<Record<string, boolean | string>>;
  /** Native-runtime resolution for the requested project. */
  resolved: readonly ResolvedCapability[];
  /** The requested project; icon URLs of project skills name it. */
  projectId?: string;
}

/** Build the catalog: precedence user > configured/built-in > plugin > discovered. */
export function buildSkillCatalog(input: CatalogInput): CatalogSkill[] {
  const entries = new Map<string, CatalogSkill>();
  const resolved = new Map(input.resolved.map((entry) => [entry.id, entry]));
  const add = (skill: SkillConfig, source: SkillSource, options: { scope?: "global" | "project"; editable?: boolean;
    invocation?: "model" | "explicit"; managed?: { active: boolean }; untrusted?: boolean;
    extra?: Pick<CatalogSkill, "pluginId" | "iconPath" | "iconUrl" | "argumentHint"> } = {}) => {
    const existing = entries.get(skill.id);
    if (existing) {
      existing.shadows.push(source);
      return;
    }
    const scope = options.scope ?? "global";
    const key = `skill:${skill.id}`;
    // Plugin skills follow their plugin; a leftover choice for the same ID does not apply.
    const choice = options.managed ? undefined
      : scope === "global" ? input.activation.skills[key]?.enabled : input.projectChoices[key] === false ? false : undefined;
    const enabled = choice ?? (options.managed ? options.managed.active : skill.enabled !== false);
    const capability = resolved.get(key);
    let state: CatalogSkill["state"] = options.untrusted ? "untrusted" : enabled ? "active" : "disabled";
    let reason: string | undefined = options.untrusted ? "untrusted" : enabled ? undefined : options.managed ? "plugin" : "user";
    if (capability && !options.untrusted) {
      state = capability.state === "active" ? "active" : capability.reason === "conflict" ? "conflict" : "disabled";
      // "disabled": the definition is off by default and the user has not chosen.
      reason = capability.state === "active" ? undefined : capability.reason === "disabled" ? "default_disabled" : capability.reason;
    }
    entries.set(skill.id, {
      id: skill.id, name: skill.name, description: skill.description ?? "", tags: skill.tags ?? [], source, scope, enabled, state,
      ...(reason ? { reason } : {}),
      toggleable: !options.managed && !options.untrusted,
      editable: Boolean(options.editable), removable: Boolean(options.editable),
      invocation: options.invocation ?? "model", revision: skillRevision(skill), shadows: [],
      ...(options.extra ?? {}),
    });
  };
  const userIds = new Set(input.user.map(({ id }) => id));
  for (const skill of input.user) add(skill, { kind: "penguin", label: "Your skills" }, { editable: true });
  for (const skill of input.configured) {
    add(skill, isBuiltinSkill(skill) ? { kind: "builtin", label: "Built-in" } : { kind: "config", label: "penguin.json" });
  }
  for (const { skill, pluginId, pluginName, active, iconPath } of input.plugins) {
    const iconUrl = pluginIconUrl(pluginId, iconPath);
    add(skill, { kind: "plugin", label: `Plugin: ${pluginName}`, pluginId }, { managed: { active },
      invocation: skill.allowImplicit === false ? "explicit" : "model",
      extra: { pluginId, ...(iconPath ? { iconPath } : {}), ...(iconUrl ? { iconUrl } : {}), ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}) } });
  }
  for (const skill of input.discovered) {
    const iconUrl = skill.trusted ? skillIconUrl(skill, skill.location === "project" ? input.projectId : undefined) : undefined;
    add(skill, { kind: skill.location, label: LOCATION_LABELS[skill.location], path: skill.sourcePath }, {
      scope: skill.location === "project" ? "project" : "global", invocation: skill.allowImplicit ? "model" : "explicit",
      untrusted: !skill.trusted, ...(iconUrl ? { extra: { iconPath: skill.iconPath, iconUrl } } : {}),
    });
  }
  for (const item of input.shadowed) {
    entries.get(item.id)?.shadows.push({ kind: item.location, label: LOCATION_LABELS[item.location], path: item.sourcePath });
  }
  const byName = new Map<string, string[]>();
  for (const entry of entries.values()) {
    const name = entry.name.trim().toLowerCase();
    byName.set(name, [...byName.get(name) ?? [], entry.id]);
  }
  for (const entry of entries.values()) {
    const same = byName.get(entry.name.trim().toLowerCase())!.filter((id) => id !== entry.id);
    if (same.length) entry.sameName = same;
    // A user skill keeps its edit rights even when it hides a built-in.
    if (!userIds.has(entry.id)) entry.editable = entry.removable = false;
  }
  return [...entries.values()];
}
