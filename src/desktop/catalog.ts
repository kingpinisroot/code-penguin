// PENGUIN: Themes on disk and the local catalog. Both are data only and work
// without network access. See "Themes and the local catalog" in docs/ARCHITECTURE.md.
//
//   GET    /api/themes                 { themes, activeThemeId }
//   POST   /api/themes/apply           { id } — null returns to the accent and system color presets
//   POST   /api/themes/import          { data } — a Penguin or T3 Code theme object or its JSON text
//   GET    /api/themes/:id/export      the theme file
//   DELETE /api/themes/:id             remove an imported theme that is not applied
//   GET    /api/catalog                { categories, entries }
//   POST   /api/catalog/install        { kind, id }
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { ConfigError, readUserSettings, saveUserTheme, type McpServerConfig, type SkillConfig } from "../config/index.js";
import { findMcpCatalogEntry } from "../mcp/catalog.js";
import { findCatalogPlugin, installedCatalogPlugin } from "../plugins/catalog.js";
import type { InstalledPlugin } from "../plugins/index.js";
import { withFileLock } from "../util/fileLock.js";
import catalogIndex from "./catalog/index.json";
import type { ProviderProfile } from "./providers.js";
import { RequestError } from "./request.js";
import { SKILL_LIMITS } from "./skill-catalog.js";
import { auditTheme, isThemeId, parseTheme, THEME_LIMITS, ThemeError, type ThemeDefinition } from "./theme.js";
import { convertThemeInput, ThemeInputTooLargeError, type ConvertedThemeInput } from "./theme-convert.js";
import arcticObsidian from "./themes/arctic-obsidian.json";
import borealMoss from "./themes/boreal-moss.json";
import coralDawn from "./themes/coral-dawn.json";
import deepCore from "./themes/deep-core.json";
import glacierBay from "./themes/glacier-bay.json";
import iceShelf from "./themes/ice-shelf.json";
import midnightSun from "./themes/midnight-sun.json";
import sastrugi from "./themes/sastrugi.json";
import twilightTundra from "./themes/twilight-tundra.json";
import whiteout from "./themes/whiteout.json";

/* ------------------------------------------------------------------ */
/* themes                                                             */
/* ------------------------------------------------------------------ */

/** A theme shipped with the app must look exactly as written, so it may not need contrast repair. */
function shippedTheme(input: unknown): ThemeDefinition {
  const theme = parseTheme(input);
  const { aa, adjusted } = auditTheme(theme);
  if (!aa || adjusted.length) throw new Error(`Bundled theme "${theme.id}" fails the contrast check: ${adjusted.join(", ") || "AA"}.`);
  return theme;
}

/** The themes shipped with the app, in gallery order: each dark theme before its light partner. */
export const BUNDLED_THEMES: readonly ThemeDefinition[] = Object.freeze([
  arcticObsidian, iceShelf, deepCore, glacierBay, midnightSun, sastrugi, twilightTundra, whiteout, borealMoss, coralDawn,
].map(shippedTheme));

export interface ThemeSummary extends ThemeDefinition {
  /** Shipped with the app; cannot be removed. */
  builtin: boolean;
  /** Stored in PENGUIN_HOME/themes; can be removed. */
  installed: boolean;
  active: boolean;
  contrast: { aa: boolean; adjusted: string[] };
}

const sameTheme = (a: ThemeDefinition, b: ThemeDefinition) => JSON.stringify(a) === JSON.stringify(b);

function invalidTheme(error: unknown): never {
  if (error instanceof ThemeError) throw new RequestError(400, error.message, "invalid_theme", { field: error.field });
  throw error;
}

/**
 * Validate an import: a Penguin theme or T3 Code theme file, as an object or
 * its JSON text. Returns the converted theme(s), their format and any notes.
 */
export function readThemeImport(data: unknown): ConvertedThemeInput {
  try { return convertThemeInput(data); }
  catch (error) {
    if (error instanceof ThemeInputTooLargeError) {
      throw new RequestError(413, error.message, "theme_too_large", { limit: error.limit });
    }
    return invalidTheme(error);
  }
}

/**
 * Imported themes in `PENGUIN_HOME/themes/<id>.json` (owner-only) and the
 * applied theme, `ui.theme` in the user configuration. Files are validated on
 * every read; a damaged, oversized or linked file is skipped.
 */
export class ThemeStore {
  readonly root: string;
  constructor(private readonly penguinHome: string) {
    this.root = path.join(penguinHome, "themes");
  }

  private async checkRoot(): Promise<boolean> {
    const info = await lstat(this.root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && !info.isDirectory()) {
      throw new RequestError(409, "The themes folder must be an ordinary folder.", "themes_unavailable");
    }
    return Boolean(info);
  }

  private async stored(id: string): Promise<ThemeDefinition | undefined> {
    const file = path.join(this.root, `${id}.json`);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.nlink > 1 || info.size > THEME_LIMITS.bytes) return undefined;
      const theme = parseTheme(JSON.parse(await readFile(file, "utf8")));
      return theme.id === id ? theme : undefined;
    } catch { return undefined; }
  }

  /** IDs of the theme files on disk, valid or not. A file can never replace a bundled theme. */
  private async storedIds(): Promise<string[]> {
    if (!await this.checkRoot()) return [];
    return (await readdir(this.root)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))
      .filter((id) => isThemeId(id) && !BUNDLED_THEMES.some((theme) => theme.id === id)).sort();
  }

  async installed(): Promise<ThemeDefinition[]> {
    const themes = await Promise.all((await this.storedIds()).slice(0, THEME_LIMITS.installed).map((id) => this.stored(id)));
    return themes.filter((theme): theme is ThemeDefinition => theme !== undefined);
  }

  async get(id: unknown): Promise<ThemeDefinition | undefined> {
    if (!isThemeId(id)) return undefined;
    return BUNDLED_THEMES.find((theme) => theme.id === id) ?? (await this.checkRoot() ? this.stored(id) : undefined);
  }

  /** The applied theme; null when none is saved, its file is gone or the configuration cannot be read. */
  async active(): Promise<ThemeDefinition | null> {
    try { return await this.get((await readUserSettings(this.penguinHome)).ui?.theme) ?? null; }
    catch { return null; }
  }

  async list(): Promise<{ themes: ThemeSummary[]; activeThemeId: string | null }> {
    const [installed, active] = await Promise.all([this.installed(), this.active()]);
    const summary = (builtin: boolean) => (theme: ThemeDefinition): ThemeSummary => {
      const { aa, adjusted } = auditTheme(theme);
      return { ...theme, builtin, installed: !builtin, active: theme.id === active?.id, contrast: { aa, adjusted } };
    };
    return { themes: [...BUNDLED_THEMES.map(summary(true)), ...installed.map(summary(false))], activeThemeId: active?.id ?? null };
  }

  async apply(id: string | null): Promise<void> {
    if (id !== null && !await this.get(id)) throw new RequestError(404, "Theme not found.", "theme_not_found");
    try { await saveUserTheme(this.penguinHome, id ?? undefined); }
    catch (error) {
      if (error instanceof ConfigError) throw new RequestError(409, error.message, "config_invalid");
      throw error;
    }
  }

  async install(theme: ThemeDefinition): Promise<void> {
    await mkdir(this.penguinHome, { recursive: true, mode: 0o700 });
    await withFileLock(`${this.root}.lock`, async () => {
      if (!await this.checkRoot()) await mkdir(this.root, { mode: 0o700 });
      const ids = await this.storedIds();
      if (ids.includes(theme.id) || BUNDLED_THEMES.some(({ id }) => id === theme.id)) {
        throw new RequestError(409, `A theme with the ID "${theme.id}" already exists.`, "theme_exists", { id: theme.id });
      }
      if (ids.length >= THEME_LIMITS.installed) {
        throw new RequestError(409, `Remove a theme first. You can keep up to ${THEME_LIMITS.installed} imported themes.`, "theme_limit",
          { limit: THEME_LIMITS.installed });
      }
      const file = path.join(this.root, `${theme.id}.json`);
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(theme, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
    });
  }

  async remove(id: string): Promise<void> {
    if (BUNDLED_THEMES.some((theme) => theme.id === id)) {
      throw new RequestError(403, "Bundled themes cannot be removed.", "theme_protected");
    }
    await withFileLock(`${this.root}.lock`, async () => {
      if (!(await this.storedIds()).includes(id)) throw new RequestError(404, "Theme not found.", "theme_not_found");
      if ((await this.active())?.id === id) throw new RequestError(409, "Apply another theme before removing this one.", "theme_active");
      await rm(path.join(this.root, `${id}.json`));
    });
  }
}

export interface DesktopRouteContext {
  body(request: IncomingMessage, limitKiB?: number): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  exclusive<T>(action: () => Promise<T>): Promise<T>;
}

export async function handleThemeRoute(request: IncomingMessage, response: ServerResponse, pathname: string,
  context: DesktopRouteContext & { themes: ThemeStore }): Promise<boolean> {
  const { themes, body, json, exclusive } = context;
  const themeById = async (id: string) => (await themes.list()).themes.find((theme) => theme.id === id) ?? null;
  if (pathname === "/api/themes" && request.method === "GET") {
    json(response, await themes.list());
    return true;
  }
  if (pathname === "/api/themes/apply" && request.method === "POST") {
    const { id } = await body(request);
    if (id !== null && typeof id !== "string") {
      throw new RequestError(400, "Choose a theme ID, or null for no theme.", "invalid_parameter", { parameter: "id" });
    }
    await exclusive(() => themes.apply(id));
    json(response, { activeThemeId: id, theme: id === null ? null : await themeById(id) });
    return true;
  }
  if (pathname === "/api/themes/import" && request.method === "POST") {
    // JSON text inside JSON can double in size; the raw theme itself is checked by readThemeImport (256 KiB for T3).
    const { data } = await body(request, 1024);
    if (data === undefined) throw new RequestError(400, "Send the theme as data.", "invalid_parameter", { parameter: "data" });
    const imported = readThemeImport(data);
    await exclusive(async () => {
      const existing = await themes.list();
      const ids = new Set(existing.themes.map((theme) => theme.id));
      for (const theme of imported.themes) {
        if (ids.has(theme.id)) {
          throw new RequestError(409, `A theme with the ID "${theme.id}" already exists.`, "theme_exists", { id: theme.id });
        }
      }
      const installed = existing.themes.filter((theme) => theme.installed).length;
      if (installed + imported.themes.length > THEME_LIMITS.installed) {
        throw new RequestError(409, `Remove a theme first. You can keep up to ${THEME_LIMITS.installed} imported themes.`, "theme_limit",
          { limit: THEME_LIMITS.installed });
      }
      for (const theme of imported.themes) await themes.install(theme);
    });
    const summaries = await Promise.all(imported.themes.map((theme) => themeById(theme.id)));
    json(response, {
      theme: summaries[0], themes: summaries, format: imported.format, notes: imported.notes,
    }, 201);
    return true;
  }
  const route = pathname.match(/^\/api\/themes\/([a-z0-9][a-z0-9-]{0,62})(\/export)?$/);
  if (route?.[2] && request.method === "GET") {
    const theme = await themes.get(route[1]);
    if (!theme) throw new RequestError(404, "Theme not found.", "theme_not_found");
    response.setHeader("Content-Disposition", `attachment; filename="${theme.id}.json"`);
    json(response, theme);
    return true;
  }
  if (route && !route[2] && request.method === "DELETE") {
    await exclusive(() => themes.remove(route[1]));
    json(response, { id: route[1], removed: true });
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* local catalog                                                      */
/* ------------------------------------------------------------------ */

export const CATALOG_KINDS = ["theme", "model", "mcp", "plugin", "skill"] as const;
export type CatalogKind = typeof CATALOG_KINDS[number];

export const CATALOG_LIMITS = Object.freeze({ entries: 200, nameChars: 60, descriptionChars: 240, tags: 8, tagChars: 32 });

interface CatalogBase { id: string; name: string; description: string; icon: string; version: string; author: string; tags: string[] }
export interface CatalogModel { providerName: string; baseUrl: string; modelId: string }
export type CatalogItem = CatalogBase & (
  | { kind: "theme"; theme: ThemeDefinition }
  | { kind: "model"; model: CatalogModel }
  /** `id` names the entry of the MCP or plugin catalog that holds the setup. */
  | { kind: "mcp" }
  | { kind: "plugin" }
  | { kind: "skill"; instructions: string });

export interface CatalogIndex { categories: Array<{ id: CatalogKind; name: string }>; entries: CatalogItem[] }

/** Validate the bundled index. Any problem is a packaging error, so it throws. */
export function parseCatalog(input: unknown): CatalogIndex {
  const fail = (message: string): never => { throw new Error(`Invalid catalog: ${message}`); };
  const object = (value: unknown, keys: readonly string[], where: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail(`${where} must be an object.`);
    const unknown = Object.keys(value).find((key) => !keys.includes(key));
    return unknown === undefined ? value as Record<string, unknown> : fail(`${where} has an unknown field "${unknown}".`);
  };
  const text = (value: unknown, limit: number, where: string): string =>
    typeof value === "string" && value.trim() === value && value && value.length <= limit ? value : fail(`${where} must be 1 to ${limit} characters.`);
  const kindOf = (value: unknown, where: string): CatalogKind =>
    CATALOG_KINDS.find((kind) => kind === value) ?? fail(`${where} has an unknown kind.`);

  const index = object(input, ["schemaVersion", "categories", "entries"], "the index");
  if (index.schemaVersion !== 1) fail("unsupported schemaVersion.");
  if (!Array.isArray(index.categories) || !Array.isArray(index.entries)) return fail("categories and entries must be lists.");
  if (index.entries.length > CATALOG_LIMITS.entries) fail(`more than ${CATALOG_LIMITS.entries} entries.`);
  const categories = index.categories.map((value, i) => {
    const category = object(value, ["id", "name"], `category ${i}`);
    return { id: kindOf(category.id, `category ${i}`), name: text(category.name, CATALOG_LIMITS.nameChars, `category ${i} name`) };
  });
  if (new Set(categories.map(({ id }) => id)).size !== categories.length) fail("duplicate category.");

  const seen = new Set<string>();
  const entries = index.entries.map((value, i): CatalogItem => {
    const kind = kindOf((value as { kind?: unknown } | null)?.kind, `entry ${i}`);
    const payload = { theme: ["theme"], model: ["model"], mcp: [], plugin: [], skill: ["instructions"] }[kind];
    const entry = object(value, ["id", "kind", "name", "description", "icon", "version", "author", "tags", ...payload], `entry ${i}`);
    const id = text(entry.id, 63, `entry ${i} id`);
    const where = `${kind} "${id}"`;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) fail(`${where} has an invalid id.`);
    if (seen.has(`${kind}:${id}`)) fail(`duplicate ${where}.`);
    seen.add(`${kind}:${id}`);
    if (!categories.some((category) => category.id === kind)) fail(`${where} has no category.`);
    const icon = text(entry.icon, 2, `${where} icon`);
    if (!/^[A-Z0-9]{1,2}$/.test(icon)) fail(`${where} icon must be a one or two character monogram.`);
    const version = text(entry.version, 32, `${where} version`);
    if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`${where} has an invalid version.`);
    if (!Array.isArray(entry.tags) || entry.tags.length > CATALOG_LIMITS.tags) return fail(`${where} needs up to ${CATALOG_LIMITS.tags} tags.`);
    const base: CatalogBase = {
      id, name: text(entry.name, CATALOG_LIMITS.nameChars, `${where} name`),
      description: text(entry.description, CATALOG_LIMITS.descriptionChars, `${where} description`),
      icon, version, author: text(entry.author, THEME_LIMITS.authorChars, `${where} author`),
      tags: entry.tags.map((tag) => text(tag, CATALOG_LIMITS.tagChars, `${where} tag`)),
    };
    if (kind === "theme") {
      const theme = shippedTheme(entry.theme);
      if (theme.id !== id || BUNDLED_THEMES.some((bundled) => bundled.id === id)) fail(`${where} must have its own theme ID.`);
      return { ...base, kind, theme };
    }
    if (kind === "model") {
      const model = object(entry.model, ["providerName", "baseUrl", "modelId"], `${where} model`);
      const baseUrl = text(model.baseUrl, 200, `${where} baseUrl`);
      if (!URL.canParse(baseUrl) || new URL(baseUrl).protocol !== "https:") fail(`${where} needs an HTTPS baseUrl.`);
      return { ...base, kind, model: { providerName: text(model.providerName, 60, `${where} providerName`), baseUrl,
        modelId: text(model.modelId, 200, `${where} modelId`) } };
    }
    if (kind === "skill") {
      return { ...base, kind, instructions: text(entry.instructions, SKILL_LIMITS.instructionChars, `${where} instructions`) };
    }
    if (kind === "mcp" ? !mcpSetup(id) : !findCatalogPlugin(id)) fail(`${where} has no installable setup.`);
    return kind === "mcp" ? { ...base, kind } : { ...base, kind };
  });
  return { categories, entries };
}

/**
 * Server settings for an MCP catalog entry that needs no further input. Null
 * for binaries, servers with access to local files (they need a folder choice)
 * and servers that need an API key.
 */
export function mcpSetup(id: string): { transport: "http"; url: string } | { transport: "stdio"; command: string; args: string } | null {
  const entry = findMcpCatalogEntry(id);
  if (!entry || !["oauth", "none"].includes(entry.authentication.type) || entry.permissions.includes("local-files")) return null;
  if (entry.installation.kind === "hosted") return { transport: "http", url: entry.installation.url };
  // The preferences store takes one argument per line.
  return entry.installation.kind === "npm" ? { transport: "stdio", command: "npx", args: `-y\n${entry.installation.packageName}` } : null;
}

/** The catalog, including the bundled themes, which are always available. */
export const CATALOG: CatalogIndex = (() => {
  const index = parseCatalog(catalogIndex);
  const bundled = BUNDLED_THEMES.map((theme): CatalogItem => ({
    kind: "theme", id: theme.id, name: theme.name, description: `A ${theme.appearance} theme that ships with Code Penguin.`,
    icon: theme.name.split(" ").map((word) => word[0]).join("").slice(0, 2).toUpperCase(), version: "1.0.0",
    author: theme.author ?? "Code Penguin", tags: [theme.appearance, "bundled"], theme,
  }));
  return { categories: index.categories, entries: [...bundled, ...index.entries] };
})();

/** What installed state is derived from; nothing about the catalog is stored. */
export interface CatalogState {
  themes: readonly ThemeDefinition[];
  providers: ReadonlyArray<Pick<ProviderProfile, "baseUrl" | "models">>;
  mcpServers: Readonly<Record<string, McpServerConfig>>;
  plugins: readonly InstalledPlugin[];
  skills: readonly Pick<SkillConfig, "id">[];
}

export function catalogInstalled(item: CatalogItem, state: CatalogState): boolean {
  switch (item.kind) {
    case "theme": return state.themes.some((theme) => sameTheme(theme, item.theme));
    case "model": {
      const { host } = new URL(item.model.baseUrl);
      return state.providers.some(({ baseUrl, models }) => URL.canParse(baseUrl) && new URL(baseUrl).host === host && models.includes(item.model.modelId));
    }
    case "mcp": return Object.values(state.mcpServers).some(({ catalogId }) => catalogId === item.id);
    case "plugin": {
      const entry = findCatalogPlugin(item.id);
      return Boolean(entry && installedCatalogPlugin(entry, state.plugins));
    }
    case "skill": return state.skills.some(({ id }) => id === item.id);
  }
}

export interface CatalogRouteContext extends DesktopRouteContext {
  themes: ThemeStore;
  state(): Promise<Omit<CatalogState, "themes">>;
  /** The existing installers; each validates and stores as its own settings page does. */
  install: {
    mcp(name: string, setup: NonNullable<ReturnType<typeof mcpSetup>>): Promise<void>;
    skill(skill: SkillConfig): Promise<void>;
    /** Clones the plugin's repository: the one install that uses the network. */
    plugin(catalogId: string): Promise<void>;
  };
  nextRun(): Record<string, unknown>;
}

export async function handleCatalogRoute(request: IncomingMessage, response: ServerResponse, pathname: string,
  context: CatalogRouteContext): Promise<boolean> {
  const { themes, json } = context;
  const currentState = async (): Promise<CatalogState> =>
    ({ ...await context.state(), themes: [...BUNDLED_THEMES, ...await themes.installed()] });
  if (pathname === "/api/catalog" && request.method === "GET") {
    const state = await currentState();
    json(response, { categories: CATALOG.categories, entries: CATALOG.entries.map((item) => {
      const { id, kind, name, description, icon, version, author, tags } = item;
      return { id, kind, name, description, icon, version, author, tags, installed: catalogInstalled(item, state),
        // `configure` opens a form; nothing is saved. Only plugin installs need the network.
        action: kind === "model" ? "configure" : "install", requiresNetwork: kind === "plugin",
        ...(kind === "theme" ? { theme: item.theme } : kind === "model" ? { configuration: item.model } : {}) };
    }) });
    return true;
  }
  if (pathname !== "/api/catalog/install" || request.method !== "POST") return false;

  const input = await context.body(request);
  const item = CATALOG.entries.find(({ kind, id }) => kind === input.kind && id === input.id);
  if (!item) throw new RequestError(404, "Catalog entry not found.", "catalog_entry_not_found");
  const { kind, id } = item;
  if (item.kind === "model") {
    // A model needs a provider profile and usually an API key, so there is nothing safe to save here.
    json(response, { kind, id, installed: catalogInstalled(item, await currentState()), action: "configure", configuration: item.model });
    return true;
  }
  const installed = await context.exclusive(async () => {
    const before = catalogInstalled(item, await currentState());
    if (item.kind === "theme") {
      if (!before) await themes.install(item.theme);
      await themes.apply(id);
      return !before;
    }
    if (before) throw new RequestError(409, `${item.name} is already installed.`, "already_installed", { kind, id });
    if (item.kind === "mcp") await context.install.mcp(id, mcpSetup(id)!);
    else if (item.kind === "plugin") await context.install.plugin(id);
    else {
      await context.install.skill({ id, name: item.name, description: item.description, instructions: item.instructions, tags: item.tags, enabled: true });
    }
    return true;
  });
  json(response, { kind, id, installed: true, action: "install",
    ...(kind === "theme" ? { activeThemeId: id } : context.nextRun()) }, installed ? 201 : 200);
  return true;
}
