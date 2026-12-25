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
import { homedir } from "node:os";
import { limitProject, tightenSandbox } from "./project-limits.js";
import { DEFAULT_CONFIG, PENGUIN_CONFIG_FILE_NAME, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME, type HookDef, type PenguinConfig, type SandboxConfig } from "./types.js";
import { ConfigError, deepMerge, assertSafePathSegment, envOverrides, isPlainObject, migrateStoredConfig, parseJsonFileForValidation, UNSAFE_PATH_SEGMENTS, validateConfig, validateSecretNotStored } from "./validate.js";

export { DEFAULT_CONFIG, PENGUIN_CONFIG_FILE_NAME, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME, type CompactionConfig, type ContextConfig, type CostConfig, type HookDef, type McpServerConfig, type ModelConfig, type ModelPrice, type PenguinConfig, type PermissionMode, type PermissionsConfig, type ProviderKind, type SandboxConfig, type SandboxMode, type SkillConfig, type TelemetryConfig, type UiConfig } from "./types.js";
export { ConfigError, deepMerge, isAbsolutePath } from "./validate.js";
export { normalizeTrustFolder, projectTrust, readTrustedProjects, setProjectTrust, TRUST_LIMITS, TRUSTED_PROJECTS_FILE_NAME, trustFromEnvironment, type ProjectTrustSource, type ProjectTrustState, type TrustedFolder } from "./trust.js";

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
  /**
   * Settings of a project whose trust is on hold until the user reviews a change (trust-review.ts): the approved and the
   * current ones. Only their restrictions apply, so that waiting for the review never lifts one.
   */
  heldProjectSettings?: readonly Partial<PenguinConfig>[];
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

/** The part of a project's settings that only counts with trust: everything filterUntrustedProjectConfig leaves out. */
export function trustedProjectSettings(config: Partial<PenguinConfig>): Partial<PenguinConfig> {
  // `agent` never comes from a project.
  const { version: _version, ui: _ui, compaction: _compaction, context: _context, projectContext: _projectContext, agent: _agent,
    cost, model, ...rest } = config;
  const { temperature: _temperature, ...routing } = model ?? {};
  return { ...rest, ...(Object.keys(routing).length ? { model: routing } : {}),
    ...(cost?.prices === undefined ? {} : { cost: { prices: cost.prices } }) };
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

/**
 * The user's settings file as text; undefined only when there is none. Any other
 * failure stops the caller: going on would silently drop the user's own rules.
 */
async function readUserConfigFile(file: string): Promise<string | undefined> {
  try { return await fsPromises.readFile(file, "utf8"); }
  catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const link = code === "ENOENT" && (await fsPromises.lstat(file).catch(() => undefined))?.isSymbolicLink();
    if (code === "ENOENT" && !link) return undefined;
    const reason = link ? "it links to a file that does not exist"
      : code === "EACCES" || code === "EPERM" ? "permission denied"
      : code === "EISDIR" ? "it is a folder"
      : message;
    throw new ConfigError(`Cannot read the settings file ${file}: ${reason}. It can contain permission rules, so ` +
      "Code Penguin does not continue without it. Make the file readable or move it away, then try again.", file);
  }
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<PenguinConfig> {
  const {
    workspace,
    penguinHome,
    overrides,
    env: envMap,
    profile,
    trustProject = false,
    heldProjectSettings = [],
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
  const userRaw = await readUserConfigFile(userConfigFile);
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
    // A profile that only the held project settings define changes nothing but its restrictions.
    const held = heldProjectSettings.some(({ profiles }) => profiles && Object.hasOwn(profiles, profile));
    const selected = merged.profiles?.[profile] ?? (held ? {} : undefined);
    if (!selected) {
      throw new ConfigError(
        `Unknown profile "${profile}". Available: ${Object.keys(merged.profiles ?? {}).join(", ") || "none"}`,
        "profiles",
      );
    }
    merged = deepMerge(merged, selected);
  }

  if (projectSandbox) merged.sandbox = tightenSandbox(merged.sandbox, projectSandbox);

  // 4. PENGUIN_ env overrides (applied after files)
  const envOver = envOverrides(effectiveEnv);
  if (Object.keys(envOver).length > 0) {
    merged = deepMerge(merged, envOver);
  }

  // 5. explicit CLI overrides (win)
  if (overrides) {
    merged = deepMerge(merged, overrides);
  }

  // 6. restrictions of a project on hold. They only take something away and come last, so nothing above lifts them:
  // the desktop's overrides give every shell the host's network.
  for (const held of heldProjectSettings) merged = limitProject(merged, held, profile);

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
  const clone = { ...config };
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const next = cursor[part];
    cursor[part] = isPlainObject(next) ? { ...next } : {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
  return clone;
}

export async function readUserSettings(penguinHome: string): Promise<PenguinConfig> {
  const file = path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME);
  const input = await readUserConfigFile(file);
  return input === undefined ? { version: DEFAULT_CONFIG.version } : migrateStoredConfig(parseJsonFileForValidation(file, input)) as PenguinConfig;
}

/** A hook definition from a settings file; undefined when it has no event or command. `pluginId` is never taken from a file. */
export function storedHook(value: unknown): HookDef | undefined {
  if (!isPlainObject(value) || typeof value.event !== "string" || typeof value.command !== "string" || !value.command) return undefined;
  const { pluginId: _pluginId, ...hook } = value;
  return { ...hook, event: value.event, command: value.command };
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
export async function updateProjectHooks(workspace: string, change: (hooks: unknown[]) => unknown[]) {
  return updateProjectSettings(workspace, ({ hooks, ...current }) => {
    const next = change(Array.isArray(hooks) ? hooks : []);
    return next.length ? { ...current, hooks: next } : current;
  });
}

export async function saveProjectContext(workspace: string, context: ProjectContext): Promise<void> {
  await updateProjectSettings(workspace, (current) => ({ ...current, projectContext: context }));
}

async function updateProjectSettings(workspace: string, change: (current: Record<string, unknown>) => Record<string, unknown>) {
  const directory = path.join(await fsPromises.realpath(workspace), PROJECT_CONFIG_DIR);
  await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fsPromises.lstat(directory)).isDirectory()) throw new Error("Project settings directory must not be a symlink.");
  const file = path.join(directory, PROJECT_CONFIG_FILE_NAME);
  const info = await fsPromises.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isFile() || info.nlink > 1)) throw new Error("Project settings must be an ordinary, singly linked file.");
  const previous = info ? await fsPromises.readFile(file, "utf8") : undefined;
  const current = previous !== undefined ? parseJsonFileForValidation(file, previous) : { version: DEFAULT_CONFIG.version };
  if (!isPlainObject(current)) throw new Error("Project settings must be a JSON object.");
  const temp = `${file}.${randomUUID()}.tmp`;
  const content = JSON.stringify(change(current), null, 2) + "\n";
  await fsPromises.writeFile(temp, content, { mode: 0o600, flag: "wx" });
  try { await fsPromises.rename(temp, file); return { previous, content }; }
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
