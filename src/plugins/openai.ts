// OpenAI (ChatGPT / Codex) plugin import. Two layouts are read:
// - portable: root `plugin.json` (Agent Plugins schema) with `skills/` and
//   `mcp.json`; OpenAI settings in `extensions["com.openai"]`, or, when that
//   object is absent, in `.codex-plugin/plugin.json`. The two never merge.
// - codex: `.codex-plugin/plugin.json` alone, naming its skills and MCP files.
// Format: https://developers.openai.com/plugins/build/plugins
//
// Skills and MCP servers are imported. Lifecycle hooks, registered ChatGPT
// apps and forwarded user environment variables are not; they are listed in
// `ignored` so the user can see what the plugin does without.
import { claudeComponents, componentId, pluginMetadata, type PluginMetadata } from "./claude.js";

export const PORTABLE_MANIFEST = "plugin.json";
export const CODEX_MANIFEST = ".codex-plugin/plugin.json";
const AGENT_PLUGINS_SCHEMA = /^https:\/\/agent-plugins\.org\/schemas\/1\.\d+\.\d+\/plugin\.schema\.json$/;
/** Manifest fields read here or that only affect presentation. */
const KNOWN_FIELDS = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords",
  "extensions", "interface", "skills", "mcpServers"]);

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function extensionOf(manifest: Record<string, unknown>): Record<string, unknown> | undefined {
  const extension = record(manifest.extensions) ? manifest.extensions["com.openai"] : undefined;
  return record(extension) ? extension : undefined;
}

/** Whether a root `plugin.json` is an Agent Plugins manifest; other tools use the same file name. */
export function isPortableManifest(value: unknown): value is Record<string, unknown> {
  return record(value) && ((typeof value.$schema === "string" && AGENT_PLUGINS_SCHEMA.test(value.$schema)) || Boolean(extensionOf(value)));
}

function interfaceMetadata(settings: Record<string, unknown>): PluginMetadata {
  const view = record(settings.interface) ? settings.interface : {};
  return pluginMetadata({ displayName: view.displayName, homepage: view.websiteURL, author: view.developerName });
}

/** Read the components of an OpenAI plugin; at least one of the two manifests must be given. */
export async function openAiComponents(directory: string, manifests: { portable?: Record<string, unknown>; codex?: unknown }) {
  const { portable } = manifests;
  const overlay = record(manifests.codex) ? manifests.codex : undefined;
  const identity = portable ?? overlay;
  if (!identity) throw new Error("OpenAI plugin manifest must be a JSON object.");
  // Agent Plugins names may contain dots; Penguin IDs may not.
  const id = typeof identity.name === "string" && /^[a-z][a-z0-9.-]{0,62}$/.test(identity.name)
    ? componentId(identity.name) : undefined;
  if (!id) throw new Error("OpenAI plugin manifest needs a lowercase plugin name that starts with a letter (up to 63 characters).");
  const inline = portable && extensionOf(portable);
  const settings = (portable ? inline ?? overlay : overlay) ?? {};
  const view = record(settings.interface) ? settings.interface : {};
  const components = await claudeComponents(directory, id, {
    // Portable packages use fixed paths; only the compatibility manifest names its components.
    ...(portable ? {} : { skills: identity.skills, mcpServers: identity.mcpServers }),
    icon: view.composerIcon, logo: view.logo,
  }, { mcpFile: portable ? "mcp.json" : ".mcp.json" }).catch((error: unknown) => {
    throw new Error((error instanceof Error ? error.message : String(error)).replaceAll("Claude plugin", "OpenAI plugin"));
  });
  const source = portable && inline ? 'extensions["com.openai"]' : CODEX_MANIFEST;
  const ignored = [...components.ignored];
  const ignore = (label: string) => { if (!ignored.includes(label)) ignored.push(label); };
  if (inline && overlay) ignore(`${CODEX_MANIFEST} (replaced by extensions["com.openai"])`);
  if (settings.hooks !== undefined) ignore(`${source}.hooks (lifecycle hooks are not imported from OpenAI plugins)`);
  if (settings.apps !== undefined) ignore(`${source}.apps (registered ChatGPT apps are not available in Penguin)`);
  if (settings.onboardingSkill !== undefined) ignore(`${source}.onboardingSkill (setup does not start automatically; run the skill yourself)`);
  const handled = new Set([...KNOWN_FIELDS, "hooks", "apps", "onboardingSkill"]);
  for (const key of Object.keys(settings)) if (!handled.has(key)) ignore(`${source}.${key.slice(0, 60)} (not supported)`);
  if (portable) {
    for (const key of Object.keys(portable)) {
      if (!KNOWN_FIELDS.has(key) || ["interface", "skills", "mcpServers"].includes(key)) {
        ignore(`${PORTABLE_MANIFEST}.${key.slice(0, 60)} (not part of the portable format)`);
      }
    }
  }
  const { iconPath } = components.metadata;
  const metadata: PluginMetadata = { ...interfaceMetadata(settings), ...pluginMetadata({ ...identity, displayName: undefined }),
    ...(iconPath ? { iconPath } : {}) };
  return { ...components, ignored, metadata, id, manifest: identity };
}
