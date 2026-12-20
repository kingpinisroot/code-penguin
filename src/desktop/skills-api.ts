// PENGUIN: Global skill catalog routes. See src/desktop/SKILLS_CONTRACT.md.
//
//   GET    /api/skills?projectId=          catalog: one entry per skill ID, with source and activation
//   POST   /api/skills                     create a user skill
//   GET    /api/skills/:id?projectId=      one entry with its instructions
//   GET    /api/skills/:id/icon            the own icon of a discovered skill (plugin icons: /api/plugins/icon)
//   PATCH  /api/skills/:id                 { enabled } — the single activation control
//   PUT    /api/skills/:id                 edit a user skill
//   DELETE /api/skills/:id?revision=       remove a user skill
//
// Built-in, penguin.json, plugin and discovered skills are read-only here.
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { SkillConfig } from "../config/index.js";
import { ICON_RESPONSE_HEADERS, readPluginIcon } from "../plugins/icon.js";
import { skillIconVersion } from "../skills/icon.js";
import { RequestError, record } from "./request.js";
import { SKILL_LIMITS, SKILLS_API_VERSION, skillRevision, type CatalogSkill } from "./skill-catalog.js";

export interface SkillCatalogView {
  skills: CatalogSkill[];
  /** Instructions and file path for one entry. */
  detail(id: string): { instructions: string; path?: string } | undefined;
}

export interface SkillRouteContext {
  catalog(projectId: string | null): Promise<SkillCatalogView>;
  /** Save the activation choice in the skill's scope (global, or the project's workspace). */
  setEnabled(projectId: string | null, skill: CatalogSkill, enabled: boolean): Promise<void>;
  /** User skills live in the desktop profile; null when it is unavailable. */
  userSkills: {
    list(): SkillConfig[];
    save(skill: SkillConfig): Promise<void>;
    remove(id: string): Promise<void>;
  } | null;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  exclusive<T>(action: () => Promise<T>): Promise<T>;
}

const ROUTE = /^\/api\/skills(?:\/([^/]+)(\/icon)?)?$/;
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CATALOG_SKILL_ID = /^[a-z0-9][a-z0-9-]{0,62}(?::[a-z0-9][a-z0-9-]{0,62})?$/;

function invalid(parameter: string, message: string): never {
  throw new RequestError(400, message, "invalid_parameter", { parameter });
}

function onlyKeys(input: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(input).find((key) => !keys.includes(key));
  if (extra) invalid(extra.slice(0, 40), `Unknown field: ${extra.slice(0, 40)}.`);
}

function text(input: Record<string, unknown>, field: string, limit: number, required: boolean) {
  const value = input[field];
  if (value === undefined && !required) return "";
  if (typeof value !== "string") invalid(field, `${field} must be text.`);
  const trimmed = (value as string).trim();
  if (required && !trimmed) invalid(field, `Enter the skill's ${field}.`);
  if (trimmed.length > limit) {
    throw new RequestError(400, `The skill's ${field} is limited to ${limit.toLocaleString("en-US")} characters.`, "too_long", { parameter: field, limit });
  }
  return trimmed;
}

/** Validate a user skill definition (create or edit). */
export function userSkillInput(input: Record<string, unknown>, id: string, enabled: boolean): SkillConfig {
  const tags = input.tags === undefined ? [] : input.tags;
  if (!Array.isArray(tags) || tags.length > SKILL_LIMITS.tags ||
      tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.trim().length > SKILL_LIMITS.tagChars)) {
    invalid("tags", `Use up to ${SKILL_LIMITS.tags} tags of up to ${SKILL_LIMITS.tagChars} characters.`);
  }
  return {
    id, name: text(input, "name", SKILL_LIMITS.nameChars, true),
    description: text(input, "description", SKILL_LIMITS.descriptionChars, false),
    instructions: text(input, "instructions", SKILL_LIMITS.instructionChars, true),
    tags: [...new Set((tags as string[]).map((tag) => tag.trim()))], enabled,
  };
}

function find(view: SkillCatalogView, id: string) {
  const skill = CATALOG_SKILL_ID.test(id) ? view.skills.find((entry) => entry.id === id) : undefined;
  if (!skill) throw new RequestError(404, "This skill is not in the catalog.", "skill_not_found");
  return skill;
}

function protectedSkill(skill: CatalogSkill): never {
  throw new RequestError(403, skill.source.kind === "builtin" ? "Built-in skills cannot be changed. Disable it instead."
    : `This skill is managed by ${skill.source.label}. Change it there, or disable it here.`, "skill_protected", { source: skill.source.kind });
}

function profile(ctx: SkillRouteContext) {
  if (!ctx.userSkills) throw new RequestError(409, "Open the installed desktop application to manage skills.", "desktop_required");
  return ctx.userSkills;
}

const projectParam = (value: unknown) => {
  if (value !== undefined && value !== null && typeof value !== "string") invalid("projectId", "Invalid project ID.");
  return (value as string | undefined) ?? null;
};

export async function handleSkillRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: SkillRouteContext): Promise<boolean> {
  const match = url.pathname.match(ROUTE);
  if (!match) return false;
  let id: string | undefined;
  if (match[1] !== undefined) {
    try { id = decodeURIComponent(match[1]); }
    catch { invalid("id", "Invalid skill ID."); }
  }
  const method = request.method ?? "GET";
  if (match[2]) {
    if (method !== "GET") return false;
    const skill = find(await ctx.catalog(url.searchParams.get("projectId")), id!);
    const { iconPath, source } = skill;
    // Only the icon discovery found for this trusted skill is served, re-verified on every read.
    const icon = iconPath && source.path && !skill.pluginId && url.searchParams.get("v") === skillIconVersion(source.path, iconPath)
      ? await readPluginIcon(path.dirname(source.path), iconPath) : undefined;
    if (!icon) throw new RequestError(404, "Icon not found.", "icon_not_found");
    response.writeHead(200, { "Content-Type": icon.contentType, ...ICON_RESPONSE_HEADERS });
    response.end(icon.data);
    return true;
  }
  if (method === "GET") {
    const view = await ctx.catalog(url.searchParams.get("projectId"));
    if (id === undefined) {
      ctx.json(response, { version: SKILLS_API_VERSION, skills: view.skills, limits: { ...SKILL_LIMITS } });
    } else {
      const skill = find(view, id);
      ctx.json(response, { version: SKILLS_API_VERSION, skill: { ...skill, ...view.detail(skill.id) } });
    }
    return true;
  }
  if (id === undefined && method === "POST") {
    const input = record(await ctx.body(request));
    onlyKeys(input, ["id", "name", "description", "instructions", "tags", "projectId"]);
    const store = profile(ctx);
    const skill = await ctx.exclusive(async () => {
      const view = await ctx.catalog(projectParam(input.projectId));
      if (store.list().length >= SKILL_LIMITS.userSkills) {
        throw new RequestError(409, `You can keep ${SKILL_LIMITS.userSkills} skills of your own.`, "skill_limit", { limit: SKILL_LIMITS.userSkills });
      }
      const requested = input.id === undefined ? undefined : input.id;
      if (requested !== undefined && (typeof requested !== "string" || !SKILL_ID.test(requested))) {
        invalid("id", "Skill IDs use lowercase letters, numbers and hyphens.");
      }
      const name = text(input, "name", SKILL_LIMITS.nameChars, true);
      const base = (requested as string | undefined) ??
        (name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 63).replace(/-+$/g, "") || "skill");
      // An ID already in the catalog belongs to that skill: a new skill never hides another.
      if (view.skills.some((entry) => entry.id === base)) {
        throw new RequestError(409, `A skill with the ID ${base} already exists.`, "skill_exists", { id: base });
      }
      const created = userSkillInput(input, base, true);
      await store.save(created);
      return created;
    });
    const view = await ctx.catalog(projectParam(input.projectId));
    ctx.json(response, { version: SKILLS_API_VERSION, skill: { ...find(view, skill.id), ...view.detail(skill.id) } }, 201);
    return true;
  }
  if (id === undefined) return false;
  if (method === "PATCH") {
    const input = record(await ctx.body(request));
    onlyKeys(input, ["enabled", "projectId"]);
    if (typeof input.enabled !== "boolean") invalid("enabled", "enabled must be true or false.");
    const projectId = projectParam(input.projectId);
    await ctx.exclusive(async () => {
      const skill = find(await ctx.catalog(projectId), id);
      if (!skill.toggleable) {
        throw new RequestError(409, skill.state === "untrusted" ? "Trust this project to use its skills."
          : `This skill follows ${skill.source.label}.`, "skill_not_toggleable", { source: skill.source.kind });
      }
      await ctx.setEnabled(projectId, skill, input.enabled as boolean);
    });
    ctx.json(response, { version: SKILLS_API_VERSION, skill: find(await ctx.catalog(projectId), id) });
    return true;
  }
  if (method === "PUT") {
    const input = record(await ctx.body(request));
    onlyKeys(input, ["name", "description", "instructions", "tags", "revision", "projectId"]);
    const store = profile(ctx);
    const projectId = projectParam(input.projectId);
    await ctx.exclusive(async () => {
      const skill = find(await ctx.catalog(projectId), id);
      if (!skill.editable) protectedSkill(skill);
      const current = store.list().find((entry) => entry.id === id)!;
      if (typeof input.revision !== "string" || input.revision !== skillRevision(current)) {
        throw new RequestError(409, "This skill changed since you opened it. Reload it to see the latest version.", "revision_conflict",
          { revision: skillRevision(current) });
      }
      await store.save(userSkillInput(input, id, current.enabled !== false));
    });
    const view = await ctx.catalog(projectId);
    ctx.json(response, { version: SKILLS_API_VERSION, skill: { ...find(view, id), ...view.detail(id) } });
    return true;
  }
  if (method === "DELETE") {
    const store = profile(ctx);
    await ctx.exclusive(async () => {
      const skill = find(await ctx.catalog(url.searchParams.get("projectId")), id);
      if (!skill.removable) protectedSkill(skill);
      const revision = url.searchParams.get("revision");
      if (revision !== null && revision !== skill.revision) {
        throw new RequestError(409, "This skill changed since you opened it.", "revision_conflict", { revision: skill.revision });
      }
      await store.remove(id);
    });
    ctx.json(response, { version: SKILLS_API_VERSION, removed: true, id });
    return true;
  }
  return false;
}
