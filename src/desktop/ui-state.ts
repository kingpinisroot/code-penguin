/**
 * Durable desktop UI state: the last view of each project (deep links and
 * deterministic restart) and the first-run onboarding checklist.
 *
 * Stored in `PENGUIN_HOME/desktop-ui-state.json`, owner-only and replaced
 * atomically under a file lock. Every field is validated on write and again
 * on read; unknown fields are dropped and a damaged file reads as empty.
 */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { withFileLock } from "../util/fileLock.js";
import { RequestError } from "./request.js";
import { parseLayout, type PersistedWorkbenchLayout } from "./workbench-layout.js";

export type { PersistedWorkbenchLayout } from "./workbench-layout.js";

export const UI_STATE_FILE_NAME = "desktop-ui-state.json";

export const UI_STATE_LIMITS = Object.freeze({
  /** Projects with a remembered view; the least recently updated are dropped first. */
  projects: 256,
  filePath: 1024,
  steps: 32,
});

/**
 * Suggested onboarding step IDs (see docs/ARCHITECTURE.md); any valid ID is
 * accepted. The server can detect each of these from real state
 * (`onboardingProgress`).
 */
export const ONBOARDING_STEPS = ["project", "model", "trust", "permissions", "first-message"] as const;

export interface ViewState {
  view: string | null;
  chatId: string | null;
  settingsSection: string | null;
  workbenchTab: string | null;
  filePath: string | null;
  updatedAt: string | null;
  /** The workbench slots and sizes. Absent until a client saved one. */
  layout?: PersistedWorkbenchLayout;
}

export interface OnboardingState {
  completedSteps: string[];
  dismissed: boolean;
  completedAt?: string;
  updatedAt?: string;
}

interface UiStateFile {
  version: 1;
  viewStates: Record<string, ViewState>;
  onboarding: OnboardingState;
}

const TOKEN = /^[a-z][a-z0-9-]{0,47}$/;
const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const EMPTY_VIEW_STATE: Readonly<ViewState> = Object.freeze({
  view: null, chatId: null, settingsSection: null, workbenchTab: null, filePath: null, updatedAt: null,
});

const emptyOnboarding = (): OnboardingState => ({ completedSteps: [], dismissed: false });

function invalid(parameter: string, message = `Invalid ${parameter}.`) {
  return new RequestError(400, message, "invalid_parameter", { parameter });
}

/**
 * A workspace-relative file path for the workbench: forward slashes, no
 * absolute paths, no `.`/`..` segments, no control characters.
 */
export function normalizeViewFilePath(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.length > UI_STATE_LIMITS.filePath || /[\x00-\x1f\x7f]/.test(value)) {
    throw invalid("filePath");
  }
  const slashed = value.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) throw invalid("filePath", "Use a path inside the project.");
  const segments = slashed.split("/").filter((segment) => segment !== "");
  if (!segments.length) return null;
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw invalid("filePath", "Use a path inside the project.");
  }
  return segments.join("/");
}

function token(value: unknown, parameter: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !TOKEN.test(value)) throw invalid(parameter);
  return value;
}

function layoutOf(value: unknown): PersistedWorkbenchLayout | undefined {
  if (value === null || value === undefined) return undefined;
  const layout = parseLayout(value);
  if (!layout) throw invalid("layout");
  return layout;
}

/**
 * Validate a view state from a client. Unknown fields are dropped; `updatedAt` is set by the server.
 * The result has a `layout` only when the input has one.
 */
export function validateViewState(input: Record<string, unknown>, now = new Date()): ViewState {
  const chatId = input.chatId;
  if (chatId !== null && chatId !== undefined && chatId !== "" && (typeof chatId !== "string" || !SESSION_ID.test(chatId))) {
    throw invalid("chatId");
  }
  const layout = layoutOf(input.layout);
  return {
    view: token(input.view, "view"),
    chatId: typeof chatId === "string" && chatId ? chatId : null,
    settingsSection: token(input.settingsSection, "settingsSection"),
    workbenchTab: token(input.workbenchTab, "workbenchTab"),
    filePath: normalizeViewFilePath(input.filePath),
    updatedAt: now.toISOString(),
    ...(layout ? { layout } : {}),
  };
}

function storedViewState(value: unknown): ViewState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  try {
    // A damaged layout costs only the layout, not the remembered view.
    const state = validateViewState({ ...input, layout: parseLayout(input.layout) });
    return { ...state, updatedAt: typeof input.updatedAt === "string" && ISO_TIME.test(input.updatedAt) ? input.updatedAt : null };
  } catch { return undefined; }
}

function stepList(value: unknown, parameter: string): string[] {
  if (!Array.isArray(value) || value.length > UI_STATE_LIMITS.steps) {
    throw invalid(parameter, `Send up to ${UI_STATE_LIMITS.steps} step IDs.`);
  }
  const steps: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !TOKEN.test(item)) throw invalid(parameter);
    if (!steps.includes(item)) steps.push(item);
  }
  return steps;
}

function storedOnboarding(value: unknown): OnboardingState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyOnboarding();
  const input = value as Record<string, unknown>;
  let completedSteps: string[] = [];
  try { completedSteps = stepList(input.completedSteps ?? [], "completedSteps"); } catch { /* damaged: no steps */ }
  return {
    completedSteps, dismissed: input.dismissed === true,
    ...(typeof input.completedAt === "string" && ISO_TIME.test(input.completedAt) ? { completedAt: input.completedAt } : {}),
    ...(typeof input.updatedAt === "string" && ISO_TIME.test(input.updatedAt) ? { updatedAt: input.updatedAt } : {}),
  };
}

/**
 * Apply an onboarding patch. Accepted fields: `completedSteps` (replace),
 * `addSteps`, `removeSteps`, `dismissed` (boolean) and `completed` (boolean:
 * true records `completedAt` once, false clears it). Unknown fields are ignored.
 */
export function applyOnboardingPatch(current: OnboardingState, input: Record<string, unknown>, now = new Date()): OnboardingState {
  let steps = input.completedSteps !== undefined ? stepList(input.completedSteps, "completedSteps") : [...current.completedSteps];
  if (input.addSteps !== undefined) for (const step of stepList(input.addSteps, "addSteps")) if (!steps.includes(step)) steps.push(step);
  if (input.removeSteps !== undefined) {
    const removed = new Set(stepList(input.removeSteps, "removeSteps"));
    steps = steps.filter((step) => !removed.has(step));
  }
  if (steps.length > UI_STATE_LIMITS.steps) throw invalid("completedSteps", `Keep up to ${UI_STATE_LIMITS.steps} completed steps.`);
  if (input.dismissed !== undefined && typeof input.dismissed !== "boolean") throw invalid("dismissed");
  if (input.completed !== undefined && typeof input.completed !== "boolean") throw invalid("completed");
  const completedAt = input.completed === true ? current.completedAt ?? now.toISOString()
    : input.completed === false ? undefined : current.completedAt;
  return {
    completedSteps: steps,
    dismissed: typeof input.dismissed === "boolean" ? input.dismissed : current.dismissed,
    ...(completedAt ? { completedAt } : {}),
    updatedAt: now.toISOString(),
  };
}

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** Facts the server derived for the suggested steps: `true` means the step is done in real state. */
export type OnboardingSignals = Partial<Record<OnboardingStep, boolean>>;

export interface OnboardingProgress {
  /** Suggested steps the server found done in real state, in ONBOARDING_STEPS order. */
  detectedSteps: OnboardingStep[];
  /** Stored (explicit) steps followed by detected steps not stored yet; at most `steps` + ONBOARDING_STEPS entries. */
  effectiveSteps: string[];
  /** Suggested steps neither stored nor detected. */
  remainingSteps: OnboardingStep[];
  /** Every suggested step is done, or the checklist was explicitly completed. */
  complete: boolean;
  /**
   * The UI should offer the setup flow: no project was chosen yet (only the
   * launcher's scratch workspace, or none) and onboarding was neither
   * completed nor dismissed.
   */
  firstRun: boolean;
}

/**
 * Combine the stored checklist with derived signals. Detection only adds
 * steps; explicit `completed` (completedAt) and `dismissed` always win over
 * `firstRun`. Pure, so the merge stays bounded and testable.
 */
export function onboardingProgress(state: OnboardingState, signals: OnboardingSignals,
  context: { projectChosen: boolean }): OnboardingProgress {
  const detectedSteps = ONBOARDING_STEPS.filter((step) => signals[step] === true);
  const effectiveSteps = [...state.completedSteps];
  for (const step of detectedSteps) if (!effectiveSteps.includes(step)) effectiveSteps.push(step);
  const remainingSteps = ONBOARDING_STEPS.filter((step) => !effectiveSteps.includes(step));
  return {
    detectedSteps, effectiveSteps, remainingSteps,
    complete: Boolean(state.completedAt) || remainingSteps.length === 0,
    firstRun: !context.projectChosen && !state.completedAt && !state.dismissed,
  };
}

export class UiStateStore {
  readonly file: string;
  constructor(private readonly penguinHome: string) {
    this.file = path.join(penguinHome, UI_STATE_FILE_NAME);
  }

  /**
   * The whole state; a missing or damaged file reads as empty. With `strict`
   * (used before a write) only a missing file reads as empty: any other read
   * error is thrown, so a temporary failure cannot replace the saved state.
   */
  async read(options: { strict?: boolean } = {}): Promise<UiStateFile> {
    const raw = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (options.strict && error?.code !== "ENOENT") throw error;
      return undefined;
    });
    let parsed: Record<string, unknown> = {};
    if (raw !== undefined) {
      try {
        const value = JSON.parse(raw);
        if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
      } catch { /* damaged: empty */ }
    }
    const viewStates: Record<string, ViewState> = {};
    const views = parsed.viewStates && typeof parsed.viewStates === "object" && !Array.isArray(parsed.viewStates)
      ? Object.entries(parsed.viewStates as Record<string, unknown>) : [];
    for (const [projectId, value] of views.slice(0, UI_STATE_LIMITS.projects)) {
      const state = PROJECT_ID.test(projectId) ? storedViewState(value) : undefined;
      if (state) viewStates[projectId] = state;
    }
    return { version: 1, viewStates, onboarding: storedOnboarding(parsed.onboarding) };
  }

  async viewState(projectId: string): Promise<ViewState> {
    const state = (await this.read()).viewStates[projectId];
    return state ? { ...state } : { ...EMPTY_VIEW_STATE };
  }

  async onboarding(): Promise<OnboardingState> {
    return (await this.read()).onboarding;
  }

  /**
   * Replace a project's view. A client that does not know `layout`, or saves only the route, omits
   * it; the stored one then stays. An explicit `null` removes it.
   */
  async saveViewState(projectId: string, input: Record<string, unknown>, now = new Date()): Promise<ViewState> {
    if (!PROJECT_ID.test(projectId)) throw invalid("projectId");
    let state = validateViewState(input, now);
    await this.update((current) => {
      const kept = input.layout === undefined ? current.viewStates[projectId]?.layout : undefined;
      if (kept) state = { ...state, layout: kept };
      const viewStates = { ...current.viewStates, [projectId]: state };
      const ids = Object.keys(viewStates);
      if (ids.length > UI_STATE_LIMITS.projects) {
        ids.sort((a, b) => (viewStates[a].updatedAt ?? "").localeCompare(viewStates[b].updatedAt ?? ""));
        for (const id of ids.slice(0, ids.length - UI_STATE_LIMITS.projects)) delete viewStates[id];
      }
      return { ...current, viewStates };
    });
    return state;
  }

  async patchOnboarding(input: Record<string, unknown>, now = new Date()): Promise<OnboardingState> {
    let next: OnboardingState | undefined;
    await this.update((current) => {
      next = applyOnboardingPatch(current.onboarding, input, now);
      return { ...current, onboarding: next };
    });
    return next!;
  }

  private async update(change: (current: UiStateFile) => UiStateFile) {
    await mkdir(this.penguinHome, { recursive: true, mode: 0o700 });
    await withFileLock(`${this.file}.lock`, async () => {
      const next = change(await this.read({ strict: true }));
      const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(next) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      try { await rename(temp, this.file); }
      finally { await rm(temp, { force: true }); }
    });
  }
}
