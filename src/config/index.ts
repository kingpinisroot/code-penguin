// PENGUIN: persistent configuration schema, layered loading, and validation.
// Layering: defaults -> $PENGUIN_HOME/penguin.json (fallback ~/.penguin/penguin.json)
//           -> project <workspace>/.penguin/settings.json -> explicit CLI overrides.
// API keys are always referenced by env var name; secret values are never stored.

import type { ProjectContext } from "../runtime/settings.js";
import { resolveToolPath } from "../tools/fsutil.js";
import { withFileLock } from "../util/fileLock.js";
import { randomUUID } from "node:crypto";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { DEFAULT_CONFIG, PENGUIN_CONFIG_FILE_NAME, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME, type HookDef, type PenguinConfig, type SandboxConfig } from "./types.js";
import { ConfigError, deepMerge, assertSafePathSegment, envOverrides, isPlainObject, migrateStoredConfig, parseJsonFileForValidation, UNSAFE_PATH_SEGMENTS, validateConfig, validateSecretNotStored } from "./validate.js";

export { DEFAULT_CONFIG, PENGUIN_CONFIG_FILE_NAME, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME, type CompactionConfig, type ContextConfig, type CostConfig, type HookDef, type McpServerConfig, type ModelConfig, type ModelPrice, type PenguinConfig, type PermissionMode, type PermissionsConfig, type ProviderKind, type SandboxConfig, type SandboxMode, type SkillConfig, type TelemetryConfig, type UiConfig } from "./types.js";
export { ConfigError, deepMerge, isAbsolutePath } from "./validate.js";

/* ------------------------------------------------------------------ */
/* public API                                                         */
/* ------------------------------------------------------------------ */

export interface LoadConfigOptions {
  workspace?: string;
  penguinHome?: string;
  overrides?: Partial<PenguinConfig>;
  env?: Record<string, string | undefined>;
  /** Named profile from `profiles` to merge before environment/CLI overrides. */
  profile?: string;
  /**
   * Trust hooks, MCP servers, provider routing and permission/sandbox changes
   * from the repository's `.penguin/settings.json`. Projects are untrusted by
   * default because cloning a repository must not execute code or redirect API
   * keys without an explicit decision.
   */
  trustProject?: boolean;
}

/**
 * Repository-controlled settings that can only be enabled with explicit trust.
 * Safe presentation preferences (model temperature, UI, compaction, budgets)
 * remain available from an untrusted project.
 */
export function filterUntrustedProjectConfig(
  config: Partial<PenguinConfig>,
): Partial<PenguinConfig> {
  const safe: Partial<PenguinConfig> = { version: config.version };
  if (config.model?.temperature !== undefined) {
    safe.model = { temperature: config.model.temperature };
  }
  if (config.ui !== undefined) safe.ui = { ...config.ui, theme: config.ui.theme, enterToSend: config.ui.enterToSend };
  if (config.compaction !== undefined) safe.compaction = config.compaction;
  // Prices from a repository could misstate spending; only user configuration may set them.
  if (config.cost !== undefined) {
    const { prices: _prices, ...cost } = config.cost;
    safe.cost = cost;
  }
  if (config.context !== undefined) safe.context = config.context;
  if (config.projectContext !== undefined) safe.projectContext = config.projectContext;
  return safe;
}

/** List security-sensitive repository settings that require explicit trust. */
export function untrustedProjectSettings(
  config: Partial<PenguinConfig>,
): string[] {
  const found: string[] = [];
  if (config.hooks !== undefined) found.push("hooks");
  if (config.mcpServers !== undefined) found.push("mcpServers");
  if (config.permissions !== undefined) found.push("permissions");
  if (config.sandbox !== undefined) found.push("sandbox");
  if (config.agent !== undefined) found.push("agent");
  if (config.profiles !== undefined) found.push("profiles");
  if (config.telemetry !== undefined) found.push("telemetry");
  if (config.cost?.prices !== undefined) found.push("cost.prices");
  const model = config.model;
  if (model) {
    for (const key of ["provider", "baseUrl", "name", "apiKeyEnv", "maxTokens", "timeoutMs", "fallbacks"] as const) {
      if (model[key] !== undefined) found.push(`model.${key}`);
    }
  }
  return found;
}

export async function readProjectSettings(workspace: string): Promise<string | undefined> {
  const relative = path.join(PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME);
  const target = await resolveToolPath(workspace, relative);
  const info = await fsPromises.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink > 1) throw new Error("Project settings must be an ordinary, singly linked file.");
  return fsPromises.readFile(target, "utf8");
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<PenguinConfig> {
  const {
    workspace,
    penguinHome,
    overrides,
    env: envMap,
    profile,
    trustProject = false,
  } = options;

  const effectiveEnv = envMap ?? process.env;
  const home =
    penguinHome ??
    effectiveEnv.PENGUIN_HOME ??
    path.join(effectiveEnv.HOME || homedir(), ".penguin");
  const userConfigFile = path.join(home, PENGUIN_CONFIG_FILE_NAME);

  const { baseUrl: defaultBaseUrl, name: defaultName, ...defaultModel } = DEFAULT_CONFIG.model!;
  let merged: PenguinConfig = { ...DEFAULT_CONFIG, model: defaultModel };

  // 1. defaults (already in merged)
  // 2. user config
  const userRaw = await fsPromises.readFile(userConfigFile, "utf8").catch(() => undefined);
  if (userRaw !== undefined) {
    const userParsed = parseJsonFileForValidation(userConfigFile, userRaw);
    validateSecretNotStored(userParsed, userConfigFile);
    merged = deepMerge(merged, migrateStoredConfig(userParsed) as Partial<PenguinConfig>);
  }

  // 3. project config
  let projectSandbox: SandboxConfig | undefined;
  if (workspace) {
    const projectConfigFile = path.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME);
    const projectRaw = await readProjectSettings(workspace);
    if (projectRaw !== undefined) {
      const projectParsed = parseJsonFileForValidation(projectConfigFile, projectRaw);
      validateSecretNotStored(projectParsed, projectConfigFile);
      const projectConfig = migrateStoredConfig(projectParsed) as Partial<PenguinConfig>;
      if (trustProject) {
        const { sandbox, agent: _agent, profiles, ...trusted } = projectConfig;
        projectSandbox = sandbox;
        merged = deepMerge(merged, {
          ...trusted,
          ...(profiles ? { profiles: Object.fromEntries(Object.entries(profiles).map(([name, options]) => {
            const { sandbox: _sandbox, agent: _preferences, ...rest } = options;
            return [name, rest];
          })) } : {}),
        });
      } else {
        merged = deepMerge(merged, filterUntrustedProjectConfig(projectConfig));
      }
    }
  }

  if (profile) {
    const selected = merged.profiles?.[profile];
    if (!selected) {
      throw new ConfigError(
        `Unknown profile "${profile}". Available: ${Object.keys(merged.profiles ?? {}).join(", ") || "none"}`,
        "profiles",
      );
    }
    merged = deepMerge(merged, selected);
  }

  if (projectSandbox) {
    merged.sandbox = {
      ...merged.sandbox,
      ...(projectSandbox.mode === "read-only" ? { mode: "read-only" } : {}),
      ...(projectSandbox.network === "blocked" ? { network: "blocked" } : {}),
      denyPaths: [...new Set([...(merged.sandbox?.denyPaths ?? []), ...(projectSandbox.denyPaths ?? [])])],
    };
  }

  // 4. PENGUIN_ env overrides (applied after files)
  const envOver = envOverrides(effectiveEnv);
  if (Object.keys(envOver).length > 0) {
    merged = deepMerge(merged, envOver);
  }

  // 5. explicit CLI overrides (win)
  if (overrides) {
    merged = deepMerge(merged, overrides);
  }

  // The default endpoint and model belong to the default provider. Another
  // provider keeps what was configured and otherwise uses its own defaults.
  const { model } = merged;
  if (model && (model.provider === defaultModel.provider || model.baseUrl === defaultBaseUrl)) {
    merged = { ...merged, model: { ...model, baseUrl: model.baseUrl ?? defaultBaseUrl, name: model.name ?? defaultName } };
  }

  validateConfig(merged, "merged config");
  return merged;
}

export function getConfigValue(config: PenguinConfig, dottedPath: string): unknown {
  let cursor: unknown = config;
  for (const part of dottedPath.split(".")) {
    if (UNSAFE_PATH_SEGMENTS.has(part)) return undefined;
    if (!isPlainObject(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

export function setConfigValue(
  config: PenguinConfig,
  dottedPath: string,
  value: unknown,
): PenguinConfig {
  const parts = dottedPath.split(".");
  if (!dottedPath || parts.length === 0) {
    throw new Error("Configuration key must not be empty");
  }
  for (const part of parts) assertSafePathSegment(part);
  const clone: Record<string, unknown> = { ...config };
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const next = cursor[part];
    cursor[part] = isPlainObject(next) ? { ...next } : {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
  return clone as unknown as PenguinConfig;
}

export async function readUserSettings(penguinHome: string): Promise<PenguinConfig> {
  const file = path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME);
  const input = await fsPromises.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return input === undefined ? { version: DEFAULT_CONFIG.version } : migrateStoredConfig(parseJsonFileForValidation(file, input)) as PenguinConfig;
}

/** A hook definition from a settings file; undefined when it has no event or command. `pluginId` is never taken from a file. */
export function storedHook(value: unknown): HookDef | undefined {
  if (!isPlainObject(value) || typeof value.event !== "string" || typeof value.command !== "string" || !value.command) return undefined;
  const { pluginId: _pluginId, ...hook } = value;
  return hook as unknown as HookDef;
}

/**
 * Hooks of the user's and the project's settings files, kept apart so neither
 * replaces the other and the project's can be held back until it is trusted.
 */
export async function loadHookLayers(workspace: string, penguinHome: string, profile?: string): Promise<{ user: HookDef[]; project: HookDef[] }> {
  const raw = await readProjectSettings(workspace);
  const layer = (config: unknown): HookDef[] => {
    if (!isPlainObject(config)) return [];
    const profiles = isPlainObject(config.profiles) ? config.profiles : {};
    const selected = profile && Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
    const hooks = isPlainObject(selected) && selected.hooks !== undefined ? selected.hooks : config.hooks;
    return Array.isArray(hooks) ? hooks.flatMap((hook) => storedHook(hook) ?? []) : [];
  };
  return {
    user: layer(await readUserSettings(penguinHome)),
    project: raw === undefined ? [] : layer(parseJsonFileForValidation(path.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME), raw)),
  };
}

/** Change the `hooks` list of the project settings file; an empty list removes the key. Grants no trust. */
export async function updateProjectHooks(workspace: string, change: (hooks: unknown[]) => unknown[]): Promise<void> {
  await updateProjectSettings(workspace, ({ hooks, ...current }) => {
    const next = change(Array.isArray(hooks) ? hooks : []);
    return next.length ? { ...current, hooks: next } : current;
  });
}

export async function saveProjectContext(workspace: string, context: ProjectContext): Promise<void> {
  await updateProjectSettings(workspace, (current) => ({ ...current, projectContext: context }));
}

async function updateProjectSettings(workspace: string, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const directory = path.join(await fsPromises.realpath(workspace), PROJECT_CONFIG_DIR);
  await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fsPromises.lstat(directory)).isDirectory()) throw new Error("Project settings directory must not be a symlink.");
  const file = path.join(directory, PROJECT_CONFIG_FILE_NAME);
  const info = await fsPromises.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isFile() || info.nlink > 1)) throw new Error("Project settings must be an ordinary, singly linked file.");
  const current = info ? parseJsonFileForValidation(file, await fsPromises.readFile(file, "utf8")) : { version: DEFAULT_CONFIG.version };
  if (!isPlainObject(current)) throw new Error("Project settings must be a JSON object.");
  const temp = `${file}.${randomUUID()}.tmp`;
  await fsPromises.writeFile(temp, JSON.stringify(change(current), null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { await fsPromises.rename(temp, file); }
  finally { await fsPromises.rm(temp, { force: true }); }
}

export interface SaveProjectConfigOptions {
  workspace: string;
  penguinHome?: string;
}

/** Persist trusted user configuration atomically with owner-only permissions. */
export async function saveUserConfig(
  penguinHome: string,
  config: PenguinConfig,
): Promise<string> {
  await fsPromises.mkdir(penguinHome, { recursive: true });
  const file = path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsPromises.writeFile(tmp, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await fsPromises.chmod(tmp, 0o600);
  await fsPromises.rename(tmp, file);
  return file;
}

/** Serialize a read-modify-write of the user configuration with every other writer, in this process or another. */
export async function withUserConfigLock<T>(penguinHome: string, action: () => Promise<T>): Promise<T> {
  await fsPromises.mkdir(penguinHome, { recursive: true });
  return withFileLock(`${path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME)}.lock`, action);
}

/** Save the applied desktop theme (`ui.theme`); undefined clears it. Other user settings are kept. */
export async function saveUserTheme(penguinHome: string, theme: string | undefined): Promise<void> {
  await withUserConfigLock(penguinHome, async () => {
    const config = await readUserSettings(penguinHome);
    const { theme: _previous, ...ui } = config.ui ?? {};
    if (theme !== undefined) config.ui = { ...ui, theme };
    else if (Object.keys(ui).length) config.ui = ui;
    else delete config.ui;
    await saveUserConfig(penguinHome, config);
  });
}

export async function saveProjectConfig(
  workspace: string,
  config: PenguinConfig,
): Promise<void> {
  const dir = path.join(workspace, PROJECT_CONFIG_DIR);
  await fsPromises.mkdir(dir, { recursive: true });
  const file = path.join(dir, PROJECT_CONFIG_FILE_NAME);
  const tmp = `${file}.${process.pid}.tmp`;
  // A repository file must never inherit the user's hooks, MCP credentials or
  // provider routing from a merged in-memory configuration.
  const safe = filterUntrustedProjectConfig(config);
  await fsPromises.writeFile(tmp, JSON.stringify(safe, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await fsPromises.chmod(tmp, 0o600);
  await fsPromises.rename(tmp, file);
}

/* ------------------------------------------------------------------ */
/* project trust                                                      */
/* ------------------------------------------------------------------ */

/** Owner-only file in PENGUIN_HOME that lists the folders the user trusts. */
export const TRUSTED_PROJECTS_FILE_NAME = "trusted-projects.json";

export const TRUST_LIMITS = Object.freeze({
  /** Most folders the trust list keeps. */
  folders: 256,
  /** Longest accepted folder path. */
  pathLength: 4096,
});

export interface TrustedFolder {
  /** Canonical (real) absolute folder path. */
  path: string;
  /** ISO time of the trust decision. */
  trustedAt: string;
}

/**
 * Where a workspace's trust comes from: `environment` (PENGUIN_TRUST_PROJECT or
 * the launcher's `--trust-project`, which applies to every workspace and cannot
 * be revoked from the app), `folder` (the workspace itself is on the trust list)
 * or `parent` (a trusted folder contains it).
 */
export type ProjectTrustSource = "environment" | "folder" | "parent";

export interface ProjectTrustState {
  workspace: string;
  trusted: boolean;
  source: ProjectTrustSource | null;
  /** The trusted folder that grants trust (`folder`/`parent` only). */
  folder: string | null;
  /** True when trust is forced for every workspace by the environment or launcher. */
  environment: boolean;
  /** False when trust comes from the environment: revoking a folder changes nothing. */
  canRevoke: boolean;
}

/** PENGUIN_TRUST_PROJECT=1|true|yes trusts every project, as before. */
export function trustFromEnvironment(env: Record<string, string | undefined> = process.env): boolean {
  return /^(?:1|true|yes)$/i.test(env.PENGUIN_TRUST_PROJECT ?? "");
}

function trustedProjectsFile(penguinHome: string): string {
  return path.join(penguinHome, TRUSTED_PROJECTS_FILE_NAME);
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes("..");
}

/**
 * Validate a folder for the trust list. Paths must be absolute, without `..`
 * segments or NUL bytes. With `mustExist`, the folder is resolved to its real
 * path and must be a directory other than the file system root or the home
 * folder. Without it (revocation), the lexical path is returned.
 */
export async function normalizeTrustFolder(input: unknown, mustExist = true): Promise<string> {
  if (typeof input !== "string" || !input || input.length > TRUST_LIMITS.pathLength || input.includes("\0")) {
    throw new ConfigError("Choose a folder path.", "trust");
  }
  if (!path.isAbsolute(input)) throw new ConfigError("Folder paths must be absolute.", "trust");
  if (hasParentSegment(input)) throw new ConfigError("Folder paths must not contain '..' segments.", "trust");
  const lexical = path.resolve(input);
  if (!mustExist) return lexical;
  let real: string;
  try { real = await fsPromises.realpath(lexical); }
  catch { throw new ConfigError("The folder does not exist.", "trust"); }
  const info = await fsPromises.stat(real);
  if (!info.isDirectory()) throw new ConfigError("Choose a folder, not a file.", "trust");
  if (await isUnsafeTrustFolder(real)) {
    throw new ConfigError("Trust a project folder, not the file system root, your home folder, a folder that contains it, or the temporary folder.", "trust");
  }
  return real;
}

/** Real and lexical spellings of a folder, so symlinked homes and temp folders match either way. */
async function folderSpellings(folder: string): Promise<string[]> {
  const lexical = path.resolve(folder);
  const real = await fsPromises.realpath(lexical).catch(() => lexical);
  return [...new Set([lexical, real])];
}

/**
 * Shared temporary folders, whatever TMPDIR / TEMP say: `tmpdir()` follows the
 * environment, so the system ones are listed as well.
 */
function systemTempFolders(): string[] {
  const folders = [tmpdir()];
  if (process.platform === "win32") {
    for (const base of [process.env.SystemRoot, process.env.windir, process.env.LOCALAPPDATA]) {
      if (base && path.isAbsolute(base)) folders.push(path.join(base, "Temp"));
    }
    for (const value of [process.env.TEMP, process.env.TMP]) if (value && path.isAbsolute(value)) folders.push(value);
  } else {
    folders.push("/tmp", "/var/tmp", "/dev/shm", "/private/tmp", "/private/var/tmp");
  }
  return folders;
}

/**
 * A folder too broad to trust: the file system root, the user's home folder or
 * any folder that contains it, and a shared temporary folder itself (the OS
 * temporary folder, `/tmp`, `/var/tmp`, `/dev/shm`).
 */
async function isUnsafeTrustFolder(folder: string): Promise<boolean> {
  const candidate = path.resolve(folder);
  if (candidate === path.parse(candidate).root) return true;
  const homes = await folderSpellings(homedir());
  if (process.env.HOME && path.isAbsolute(process.env.HOME)) homes.push(...await folderSpellings(process.env.HOME));
  if (homes.some((home) => folderContains(candidate, home))) return true;
  const temps = (await Promise.all(systemTempFolders().map((folder) => folderSpellings(folder)))).flat();
  return temps.includes(candidate);
}

function parseTrustedFolders(raw: string): TrustedFolder[] {
  const parsed = JSON.parse(raw) as { folders?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.folders)) return [];
  const seen = new Set<string>();
  const folders: TrustedFolder[] = [];
  for (const item of parsed.folders.slice(0, TRUST_LIMITS.folders)) {
    const entry = item as Partial<TrustedFolder> | null;
    if (!entry || typeof entry.path !== "string" || !path.isAbsolute(entry.path) || hasParentSegment(entry.path) ||
        entry.path.length > TRUST_LIMITS.pathLength || entry.path.includes("\0") || seen.has(entry.path)) continue;
    seen.add(entry.path);
    folders.push({ path: entry.path, trustedAt: typeof entry.trustedAt === "string" ? entry.trustedAt : "" });
  }
  return folders;
}

/**
 * The persistent trust list. A missing or unreadable file trusts nothing, so
 * damage to it can only remove trust, never grant it.
 */
export async function readTrustedProjects(penguinHome: string): Promise<TrustedFolder[]> {
  const raw = await fsPromises.readFile(trustedProjectsFile(penguinHome), "utf8").catch(() => undefined);
  if (raw === undefined) return [];
  try { return parseTrustedFolders(raw); }
  catch { return []; }
}

function folderContains(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

/**
 * Whether a workspace is trusted. `forced` (the launcher's trust option) and the
 * environment variable trust every workspace; otherwise the workspace's real
 * path must be a trusted folder or lie inside one.
 */
export async function projectTrust(penguinHome: string, workspace: string,
  options: { forced?: boolean; env?: Record<string, string | undefined> } = {}): Promise<ProjectTrustState> {
  const environment = Boolean(options.forced) || trustFromEnvironment(options.env);
  const real = await fsPromises.realpath(workspace).catch(() => path.resolve(workspace));
  // Entries written before the broad-folder checks (root, home, its parents, temp) grant nothing.
  const listed = await readTrustedProjects(penguinHome);
  const unsafe = await Promise.all(listed.map((item) => isUnsafeTrustFolder(item.path)));
  const folders = listed.filter((_, index) => !unsafe[index]);
  const exact = folders.find((item) => item.path === real);
  const parent = exact ? undefined : folders.filter((item) => folderContains(item.path, real))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const match = exact ?? parent;
  return {
    workspace: real, trusted: environment || Boolean(match),
    source: environment ? "environment" : exact ? "folder" : parent ? "parent" : null,
    folder: match?.path ?? null, environment, canRevoke: !environment && Boolean(match),
  };
}

let trustWrites: Promise<unknown> = Promise.resolve();

/**
 * Add (`trusted: true`) or remove a folder from the trust list. Granting
 * requires an existing folder (see normalizeTrustFolder); revoking removes the
 * folder by its real path when it still exists, else by its lexical path.
 * Writes are serialized in this process and replace the file atomically with
 * owner-only permissions. Returns the new list.
 */
export async function setProjectTrust(penguinHome: string, folder: unknown, trusted: boolean,
  now: () => Date = () => new Date()): Promise<TrustedFolder[]> {
  const target = trusted ? await normalizeTrustFolder(folder, true)
    : await normalizeTrustFolder(folder, true).catch(() => normalizeTrustFolder(folder, false));
  const write = trustWrites.then(async () => {
    const current = await readTrustedProjects(penguinHome);
    const lexical = await normalizeTrustFolder(folder, false);
    let next = current.filter((item) => item.path !== target && item.path !== lexical);
    if (trusted) {
      if (next.length >= TRUST_LIMITS.folders) throw new ConfigError(`Trust at most ${TRUST_LIMITS.folders} folders.`, "trust");
      next = [...next, { path: target, trustedAt: now().toISOString() }];
    }
    if (next.length === current.length && !trusted) return current;
    await fsPromises.mkdir(penguinHome, { recursive: true, mode: 0o700 });
    const file = trustedProjectsFile(penguinHome);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await fsPromises.writeFile(tmp, JSON.stringify({ version: 1, folders: next }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fsPromises.chmod(tmp, 0o600);
    await fsPromises.rename(tmp, file);
    return next;
  });
  trustWrites = write.catch(() => undefined);
  return write;
}
