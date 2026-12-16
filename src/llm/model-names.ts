import type { ProviderModel } from "./models.js";
import type { ReasoningOptions } from "./reasoning.js";

interface ModelPreferences {
  name?: string;
  reasoning?: ReasoningOptions;
  /** Explicit owner-provided context limit, used when discovery has none. */
  contextWindow?: number;
  /** Explicit owner-provided completion budget; omitted from requests when unset. */
  maxTokens?: number;
  discovered?: Omit<ProviderModel, "id">;
}

export type ModelCatalog = { modelPreferences?: Record<string, ModelPreferences> };

export function modelPreference(profile: ModelCatalog | undefined, model: string) {
  const preferences = profile?.modelPreferences ?? {};
  return Object.hasOwn(preferences, model) ? preferences[model] : undefined;
}

export function desktopModelName(profile: ModelCatalog | undefined, model: string) {
  const choice = modelPreference(profile, model);
  return choice?.name || choice?.discovered?.name || formatModelName(model);
}

export function formatModelName(id: string) {
  const name = id.split("/").filter(Boolean).at(-1) || id;
  return name.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}
