// The workbench layout as data: an upper slot with one leaf, a lower slot with the terminal, the
// side chat or both, and the sizes the user chose. Pure, so the renderer, the view state on the
// server (ui-state.ts) and the tests share one set of rules. See WORKBENCH_CONTRACT.md.

export type UpperLeaf = "diffs" | "review" | "files" | "browser" | "details" | "drafts" | "artifacts";
export type LowerLeaf = "terminal" | "sidechat";
export type WorkbenchLeaf = UpperLeaf | LowerLeaf;
/** One button of the tool rail. */
export type ToolName = "changes" | "files" | "terminal" | "browser" | "sidechat" | "context";
export type WorkbenchDestination = "Git" | "Tools";
export type WorkbenchSlot = "upper" | "lower";

export interface WorkbenchLayout {
  upper: UpperLeaf | null;
  /** Open lower leaves, the one used last at the end. Both share the slot side by side. */
  lower: readonly LowerLeaf[];
  focus: WorkbenchSlot;
  /** Preferred height of the lower slot in CSS px. Clamp it with `clampLowerHeight` to display it. */
  lowerHeight: number;
  /** Only widths the user set. Without one, `defaultWidth` applies. */
  widths: Partial<Record<WorkbenchDestination, number>>;
}

/** The layout as `ViewState.layout` stores it. */
export type PersistedWorkbenchLayout = WorkbenchLayout;

export interface WorkbenchTool {
  readonly destination: WorkbenchDestination;
  readonly slot: WorkbenchSlot;
  /** The first leaf opens when the tool has no remembered one. */
  readonly leaves: readonly [WorkbenchLeaf, ...WorkbenchLeaf[]];
}

export const TOOLS: Readonly<Record<ToolName, WorkbenchTool>> = Object.freeze({
  changes: { destination: "Git", slot: "upper", leaves: ["diffs", "review"] },
  files: { destination: "Tools", slot: "upper", leaves: ["files"] },
  terminal: { destination: "Tools", slot: "lower", leaves: ["terminal"] },
  browser: { destination: "Tools", slot: "upper", leaves: ["browser"] },
  sidechat: { destination: "Tools", slot: "lower", leaves: ["sidechat"] },
  context: { destination: "Tools", slot: "upper", leaves: ["details", "drafts", "artifacts"] },
});

export const UPPER_LEAVES: readonly UpperLeaf[] = Object.freeze(["diffs", "review", "files", "browser", "details", "drafts", "artifacts"]);
export const LOWER_LEAVES: readonly LowerLeaf[] = Object.freeze(["terminal", "sidechat"]);

export const LAYOUT_LIMITS = Object.freeze({
  lowerHeight: 333,
  minUpperHeight: 240,
  minLowerHeight: 160,
  /** Largest stored height. The display limit depends on the window. */
  maxLowerHeight: 10_000,
  minWidth: 360,
  maxWidth: 1040,
  /** Room the chat keeps beside the workbench. */
  chatWidth: 416,
  /** Git opens wide enough for side-by-side diffs where the window allows it. */
  gitWidth: 920,
  gitNarrowWidth: 480,
  toolsWidth: 440,
});

export const isUpperLeaf = (value: unknown): value is UpperLeaf => UPPER_LEAVES.includes(value as UpperLeaf);
export const isLowerLeaf = (value: unknown): value is LowerLeaf => LOWER_LEAVES.includes(value as LowerLeaf);
export const isWorkbenchLeaf = (value: unknown): value is WorkbenchLeaf => isUpperLeaf(value) || isLowerLeaf(value);

/** A closed workbench with default sizes. */
export const emptyLayout = (): WorkbenchLayout =>
  ({ upper: null, lower: [], focus: "upper", lowerHeight: LAYOUT_LIMITS.lowerHeight, widths: {} });

// ---- Lookups ------------------------------------------------------------------

export const slotOf = (leaf: WorkbenchLeaf): WorkbenchSlot => isLowerLeaf(leaf) ? "lower" : "upper";

export function toolOf(leaf: WorkbenchLeaf): ToolName {
  return (Object.keys(TOOLS) as ToolName[]).find((name) => TOOLS[name].leaves.includes(leaf))!;
}

export const destinationOf = (leaf: WorkbenchLeaf): WorkbenchDestination => TOOLS[toolOf(leaf)].destination;

export const hasLower = (layout: WorkbenchLayout, leaf: LowerLeaf): boolean => layout.lower.includes(leaf);

/** The one leaf the `workbenchTab` route names, or null while the workbench is closed. */
export function focusedLeaf(layout: WorkbenchLayout): WorkbenchLeaf | null {
  const lower = layout.lower.at(-1) ?? null;
  return layout.focus === "lower" ? lower ?? layout.upper : layout.upper ?? lower;
}

// ---- Changes ------------------------------------------------------------------
// Each returns a new layout. A slot that empties hands the focus to the other one.

/** Show a leaf in its slot and focus it. The other slot, and the other lower leaf, stay open. */
export function openLeaf(layout: WorkbenchLayout, leaf: WorkbenchLeaf): WorkbenchLayout {
  return isLowerLeaf(leaf)
    ? { ...layout, lower: [...layout.lower.filter((open) => open !== leaf), leaf], focus: "lower" }
    : { ...layout, upper: leaf, focus: "upper" };
}

/** Close a slot. With `leaf`, only that leaf closes, and nothing happens when it is not open. */
export function closeSlot(layout: WorkbenchLayout, slot: WorkbenchSlot, leaf?: WorkbenchLeaf): WorkbenchLayout {
  const upper = slot === "upper" && (leaf === undefined || leaf === layout.upper) ? null : layout.upper;
  const lower = slot === "lower" ? layout.lower.filter((open) => leaf !== undefined && open !== leaf) : layout.lower;
  const focus = upper === null && lower.length ? "lower" : !lower.length ? "upper" : layout.focus;
  return { ...layout, upper, lower, focus };
}

export function toggleLower(layout: WorkbenchLayout, leaf: LowerLeaf): WorkbenchLayout {
  return hasLower(layout, leaf) ? closeSlot(layout, "lower", leaf) : openLeaf(layout, leaf);
}

/** What a click on a rail button does. An upper tool reopens at the leaf it last showed. */
export function toggleTool(layout: WorkbenchLayout, tool: ToolName,
  lastUpperByTool: Partial<Record<ToolName, UpperLeaf>> = {}): WorkbenchLayout {
  const { leaves } = TOOLS[tool];
  const [first] = leaves;
  if (isLowerLeaf(first)) return toggleLower(layout, first);
  if (layout.upper && toolOf(layout.upper) === tool) return closeSlot(layout, "upper");
  const last = lastUpperByTool[tool];
  return openLeaf(layout, last && leaves.includes(last) ? last : first);
}

// ---- Sizes --------------------------------------------------------------------

export interface SizeLimits { min: number; max: number }

export function widthLimits({ innerWidth, mainOffsetLeft, railWidth }:
  { innerWidth: number; mainOffsetLeft: number; railWidth: number }): SizeLimits {
  const { minWidth: min, maxWidth, chatWidth } = LAYOUT_LIMITS;
  return { min, max: Math.max(min, Math.min(maxWidth, innerWidth - mainOffsetLeft - railWidth - chatWidth)) };
}

/** The width of a destination the user never resized. */
export function defaultWidth(destination: WorkbenchDestination, limits: SizeLimits): number {
  const { gitWidth, gitNarrowWidth, toolsWidth } = LAYOUT_LIMITS;
  if (destination === "Tools") return toolsWidth;
  return limits.max >= gitWidth ? gitWidth : gitNarrowWidth;
}

/** The height to display. When a container cannot fit both minimums, the lower slot keeps its own. */
export function clampLowerHeight(requested: number, containerHeight: number): number {
  const { lowerHeight, minUpperHeight, minLowerHeight } = LAYOUT_LIMITS;
  const wanted = Number.isFinite(requested) ? requested : lowerHeight;
  return Math.round(Math.max(minLowerHeight, Math.min(wanted, containerHeight - minUpperHeight)));
}

// ---- Stored layouts -----------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * A layout that crossed a storage or HTTP boundary, or undefined when any field is invalid.
 * Absent fields get their defaults, unknown ones are dropped, and saved widths stay as they are.
 */
export function parseLayout(value: unknown): PersistedWorkbenchLayout | undefined {
  if (!isRecord(value)) return undefined;
  const { upper = null, lower = [], lowerHeight = LAYOUT_LIMITS.lowerHeight, widths = {} } = value;
  if (upper !== null && !isUpperLeaf(upper)) return undefined;
  if (!Array.isArray(lower) || !lower.every(isLowerLeaf) || new Set(lower).size !== lower.length) return undefined;
  const { focus = !upper && lower.length ? "lower" : "upper" } = value;
  if (focus !== "upper" && focus !== "lower") return undefined;
  if (typeof lowerHeight !== "number" || !Number.isFinite(lowerHeight) || !isRecord(widths)) return undefined;
  const { Git, Tools } = widths;
  if ((Git !== undefined && !positive(Git)) || (Tools !== undefined && !positive(Tools))) return undefined;
  return {
    upper, lower: [...lower], focus,
    lowerHeight: Math.max(LAYOUT_LIMITS.minLowerHeight, Math.min(LAYOUT_LIMITS.maxLowerHeight, lowerHeight)),
    widths: { ...(Git === undefined ? {} : { Git }), ...(Tools === undefined ? {} : { Tools }) },
  };
}

/** Local storage keys that hold a project's layout. All but `tabs` and `panels` are read only. */
export const layoutStorageKeys = (projectId: string) => ({
  tabs: `penguin-tabs:${projectId}`,
  panels: { Git: `penguin-panel-v2:${projectId}:Git`, Tools: `penguin-panel-v2:${projectId}:Tools` },
  projectWidth: `penguin-workbench-width:${projectId}`,
  globalWidth: "workbench-width",
});

/** Every place a layout may be stored, as read. Local storage gives strings or null. */
export interface LayoutSources {
  /** `ViewState.layout`. */
  durable?: unknown;
  /** The `penguin-tabs:<project>` record, version 1 or 2, parsed or as JSON. */
  tabs?: unknown;
  /** `penguin-panel-v2:<project>:<destination>`. */
  panels?: Partial<Record<WorkbenchDestination, unknown>>;
  /** `penguin-workbench-width:<project>`. */
  projectWidth?: unknown;
  /** `workbench-width`, from before widths belonged to a project. */
  globalWidth?: unknown;
}

function savedWidth(...values: unknown[]): number | undefined {
  return values.map((value) => typeof value === "string" ? Number(value) : value).find(positive);
}

function tabsLayout(value: unknown): PersistedWorkbenchLayout | undefined {
  let record = value;
  if (typeof record === "string") {
    try { record = JSON.parse(record); } catch { return undefined; }
  }
  if (!isRecord(record)) return undefined;
  // Version 2 records may carry the slots beside the old fields.
  if ("upper" in record || "lower" in record) {
    const { upper, lower, focus, lowerHeight } = record;
    const slots = parseLayout({ upper, lower, focus, lowerHeight });
    if (slots) return slots;
  }
  return isWorkbenchLeaf(record.active) ? openLeaf(emptyLayout(), record.active) : undefined;
}

/**
 * The layout to start a project with. The durable one wins, then the tab record, whose old single
 * `active` leaf fills its slot alone. The leaves come back as they were saved, so whether the
 * workbench opens at all stays the route's decision. Widths are the saved ones, never widened to a
 * newer default; a destination without one has no entry.
 */
export function migrateLayout({ durable, tabs, panels = {}, projectWidth, globalWidth }: LayoutSources): WorkbenchLayout {
  const layout = parseLayout(durable) ?? tabsLayout(tabs) ?? emptyLayout();
  const widths: WorkbenchLayout["widths"] = {};
  for (const destination of ["Git", "Tools"] as const) {
    const width = savedWidth(layout.widths[destination], panels[destination], projectWidth, globalWidth);
    if (width !== undefined) widths[destination] = width;
  }
  return { ...layout, widths };
}
