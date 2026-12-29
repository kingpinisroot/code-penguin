/**
 * Unified desktop search (`GET /api/search`): query validation, a shared
 * ranking function and the static settings catalog. The server supplies the
 * thread, file, command and integration sources; this module never touches
 * the file system.
 */
import { RequestError } from "./request.js";

export const SEARCH_KINDS = ["threads", "messages", "files", "commands", "settings", "integrations"] as const;
/** Message text is searched only from this many characters on: each search opens the project's chat files. */
export const MESSAGE_SEARCH_MIN_QUERY = 3;
/** Time the message search may spend opening chat files, inside the overall search budget. */
export const MESSAGE_SEARCH_BUDGET_MS = 1500;
export type SearchKind = typeof SEARCH_KINDS[number];

export const SEARCH_LIMITS = Object.freeze({ query: 200, terms: 8, perGroup: 50, defaultPerGroup: 8 });

export interface SearchItem {
  id: string;
  label: string;
  sublabel?: string;
  /** Icon symbol ID from index.html (`i-…`), or a served icon URL starting with `/api/`. */
  icon?: string;
  /** Thread and message hits only: a short redacted excerpt around the match. */
  snippet?: string;
  payload: Record<string, unknown>;
}

export interface SearchGroup {
  kind: SearchKind;
  items: SearchItem[];
  /** Matches in this group before the per-group limit. */
  total: number;
  truncated: boolean;
  /** Set when this source could not be searched (`unavailable`); the other groups are unaffected. */
  error?: "unavailable";
}

export interface SearchRequest { query: string; terms: string[]; kinds: SearchKind[]; limit: number; projectId?: string }

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function invalid(parameter: string, message = `Invalid ${parameter}.`) {
  return new RequestError(400, message, "invalid_parameter", { parameter });
}

/** Validate the query string of `GET /api/search`. */
export function parseSearchRequest(params: URLSearchParams): SearchRequest {
  const raw = params.get("q") ?? params.get("query") ?? "";
  if (raw.length > SEARCH_LIMITS.query) throw invalid("q", `Search with up to ${SEARCH_LIMITS.query} characters.`);
  if (/[\x00-\x1f\x7f]/.test(raw)) throw invalid("q");
  const query = raw.trim();
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, SEARCH_LIMITS.terms);
  const kindsText = params.get("kinds");
  let kinds: SearchKind[] = [...SEARCH_KINDS];
  if (kindsText !== null && kindsText.trim() !== "") {
    const requested = kindsText.split(",").map((item) => item.trim()).filter(Boolean);
    if (requested.length > SEARCH_KINDS.length * 2 || requested.some((kind) => !(SEARCH_KINDS as readonly string[]).includes(kind))) {
      throw invalid("kinds", `Choose kinds from: ${SEARCH_KINDS.join(", ")}.`);
    }
    kinds = SEARCH_KINDS.filter((kind) => requested.includes(kind));
  }
  const limitText = params.get("limit");
  const limit = limitText === null || limitText === "" ? SEARCH_LIMITS.defaultPerGroup : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMITS.perGroup) throw invalid("limit");
  const projectId = params.get("projectId") ?? undefined;
  if (projectId !== undefined && !PROJECT_ID.test(projectId)) throw invalid("projectId");
  return { query, terms, kinds, limit, ...(projectId ? { projectId } : {}) };
}

/**
 * Score a candidate: every term must occur in the label or in one of the
 * extra fields. Label matches rank above extra matches; a match at the
 * start of the label or of a word ranks higher. Zero means no match.
 */
export function scoreMatch(terms: readonly string[], label: string, extra: ReadonlyArray<string | undefined> = []): number {
  if (!terms.length) return 1;
  const name = label.toLowerCase();
  const rest = extra.filter(Boolean).join("\n").toLowerCase();
  let score = 0;
  for (const term of terms) {
    const at = name.indexOf(term);
    if (at === 0) score += 60;
    else if (at > 0) score += /[\s\-_/.:@]/.test(name[at - 1]) ? 40 : 25;
    else if (rest.includes(term)) score += 8;
    else return 0;
  }
  if (name === terms.join(" ")) score += 50;
  return score;
}

/** Keep the best `limit` scored candidates, in score order (stable for ties). */
export function rankGroup(kind: SearchKind, candidates: Array<{ score: number; item: SearchItem }>, limit: number): SearchGroup {
  const matches = candidates.filter((candidate) => candidate.score > 0)
    .map((candidate, index) => ({ ...candidate, index }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  return { kind, items: matches.slice(0, limit).map(({ item }) => item), total: matches.length, truncated: matches.length > limit };
}

/** A settings destination: its section (the Settings navigation) and an optional field anchor. */
export interface SettingsEntry { section: string; label: string; anchor?: string; keywords?: string }

/**
 * Settings sections and their main fields, as shown in index.html. Payloads
 * name `{ view: "settings", settingsSection, anchor? }`, matching the view state.
 */
export const SETTINGS_CATALOG: readonly SettingsEntry[] = Object.freeze([
  { section: "interface", label: "Interface", keywords: "appearance look" },
  { section: "interface", label: "Theme", anchor: "theme", keywords: "dark light system mode" },
  { section: "interface", label: "Accent color", anchor: "accent", keywords: "colour highlight" },
  { section: "interface", label: "System color", anchor: "system-color", keywords: "colour palette" },
  { section: "interface", label: "Custom colors", anchor: "palette", keywords: "colour hex hue saturation brightness" },
  { section: "interface", label: "Density", anchor: "density", keywords: "compact spacing" },
  { section: "interface", label: "Send message with", anchor: "enter-to-send", keywords: "enter shortcut chat input composer" },
  { section: "interface", label: "While a run is active", anchor: "during-run", keywords: "queue steer composer" },
  { section: "agent", label: "Agent", keywords: "behavior behaviour" },
  { section: "agent", label: "Autonomy", anchor: "autonomy", keywords: "agent-wide behavior" },
  { section: "agent", label: "Communication", anchor: "communication", keywords: "style verbosity" },
  { section: "agent", label: "System prompt", anchor: "system-prompt", keywords: "mode" },
  { section: "agent", label: "Custom instructions", anchor: "custom-instructions", keywords: "prompt" },
  { section: "agent", label: "Workflow instructions", anchor: "workflow-instructions", keywords: "prompt" },
  { section: "models", label: "Models", keywords: "llm" },
  { section: "models", label: "Providers & Models", anchor: "providers", keywords: "api key endpoint provider" },
  { section: "models", label: "Default provider", anchor: "default-provider", keywords: "run defaults" },
  { section: "models", label: "Default model", anchor: "default-model", keywords: "run defaults" },
  { section: "models", label: "Fallback order", anchor: "fallbacks", keywords: "provider fallback" },
  { section: "models", label: "Model turn limit", anchor: "max-turns", keywords: "max turns" },
  { section: "models", label: "Automatic continuations", anchor: "auto-continue", keywords: "continue" },
  { section: "models", label: "Runtimes", anchor: "runtimes", keywords: "codex claude opencode antigravity muse" },
  { section: "integrations", label: "Integrations", keywords: "mcp skills hooks plugins" },
  { section: "workspace", label: "Workspace", keywords: "project" },
  { section: "workspace", label: "Project instructions", anchor: "project-instructions", keywords: "project-specific behavior" },
  { section: "security", label: "Security", keywords: "safety" },
  { section: "security", label: "Permissions and sandbox", anchor: "permissions", keywords: "approval preset full access sandbox" },
  { section: "security", label: "Default permission preset", anchor: "default-permission-preset", keywords: "approval" },
  { section: "security", label: "Project trust", anchor: "trust", keywords: "trusted folders revoke" },
]);

const SETTINGS_ICONS: Readonly<Record<string, string>> = Object.freeze({
  interface: "i-interface", agent: "i-reason", models: "i-models", integrations: "i-plugin", workspace: "i-workspace", security: "i-shield",
});

const SECTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  interface: "Interface", agent: "Agent", models: "Models", integrations: "Integrations", workspace: "Workspace", security: "Security",
});

export function searchSettings(terms: readonly string[], limit: number): SearchGroup {
  return rankGroup("settings", SETTINGS_CATALOG.map((entry) => ({
    score: scoreMatch(terms, entry.label, [entry.keywords, SECTION_LABELS[entry.section]]),
    item: {
      id: `settings:${entry.section}${entry.anchor ? `:${entry.anchor}` : ""}`, label: entry.label,
      ...(entry.anchor ? { sublabel: `Settings › ${SECTION_LABELS[entry.section]}` } : { sublabel: "Settings" }),
      icon: SETTINGS_ICONS[entry.section],
      payload: { view: "settings", settingsSection: entry.section, ...(entry.anchor ? { anchor: entry.anchor } : {}) },
    },
  })), limit);
}

/** A workspace-relative file path match, ranked on the base name first. */
export function scoreFile(terms: readonly string[], file: string): number {
  const base = file.slice(file.lastIndexOf("/") + 1);
  const baseScore = scoreMatch(terms, base, [file]);
  if (!baseScore) return 0;
  // Shorter paths first among equal name matches.
  return baseScore + Math.max(0, 10 - file.split("/").length);
}

/** File queries that look like paths outside the workspace match nothing. */
export function isTraversalQuery(query: string): boolean {
  const slashed = query.replace(/\\/g, "/");
  return slashed.startsWith("/") || slashed.startsWith("~") || /^[A-Za-z]:/.test(slashed) ||
    slashed.split("/").some((segment) => segment === "..");
}

/**
 * Environment files (`.env`, `.env.local`, … but not `.env.example`) at any
 * depth: never offered by name in file search. Mirrors the sandbox deny rule,
 * so results stay hidden even if a listing source does not apply it.
 */
export function isEnvironmentFile(file: string): boolean {
  return file.split("/").some((segment) => segment === ".env" || (segment.startsWith(".env.") && segment !== ".env.example"));
}
