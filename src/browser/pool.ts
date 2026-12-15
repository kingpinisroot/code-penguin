// A pool of workbench browser slots, so concurrent native runs each get their
// own page. Like agent.ts it has no Electron imports: electron.mjs supplies one
// BrowserSlotAdapter per slot (a WebContentsView in the shared browser session).
// Contract: src/desktop/BROWSER_AGENT_CONTRACT.md ("Concurrent browser sessions").
import { BrowserAgent, type BrowserAgentState, type BrowserBindOptions, type BrowserPage, type BrowserPageError,
  type BrowserPageState, type BrowserRunHost } from "./agent.js";

export type BrowserSlotKind = "primary" | "run";

/** One browser session as the renderer's session switcher shows it. */
export interface BrowserSlotSummary {
  id: string;
  kind: BrowserSlotKind;
  label: string;
  /** The conversation that uses (or last used) this slot, when known. */
  sessionId: string | null;
  /** The run that controls this slot, or null when idle. */
  runId: string | null;
  url: string;
  title: string;
  loading: boolean;
  /** True for the slot the Browser tab shows. */
  active: boolean;
}

/**
 * The `workbench-browser:state` payload. The top-level fields describe the
 * active slot exactly as the single-browser state did; `activeSlotId` and
 * `slots` are additive.
 */
export interface BrowserPoolState {
  visible: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: BrowserPageError | null;
  httpStatus: number | null;
  agent: BrowserAgentState | null;
  activeSlotId: string;
  slots: BrowserSlotSummary[];
}

/** What the pool tells a slot adapter about its place in the window. */
export interface BrowserSlotContext {
  id: string;
  kind: BrowserSlotKind;
  /** Call whenever the slot's page state changes. */
  onChange(): void;
  /** True only while the window shows the Browser tab and this is the active slot. */
  isVisible(): boolean;
  /** True while this is the active slot (shown or not). */
  isActive(): boolean;
}

/** One page of the pool, supplied by the Electron main process. */
export interface BrowserSlotAdapter {
  readonly id: string;
  /** The driver the slot's BrowserAgent uses. `page.state().visible` must follow `isVisible()`. */
  readonly page: BrowserPage;
  getState(): Omit<BrowserPageState, "visible">;
  /** Create the view if it does not exist yet. */
  ensureView(): void;
  setVisible(visible: boolean): void;
  /** Re-apply bounds: the requested bounds for the active slot, a default viewport otherwise. */
  layout(): void;
  /** A user navigation from the address bar; validates the input. */
  navigate(url: string): Promise<void>;
  back(): void;
  forward(): void;
  reload(): void;
  /** Close the view and its WebContents. Called once. */
  destroy(): void;
}

export interface BrowserPoolOptions {
  /** Most slots at once, the primary included (default 8, at least 1). */
  maxSlots?: number;
  createSlot(context: BrowserSlotContext): BrowserSlotAdapter;
  /** Called whenever getState() changes. */
  onChange?: () => void;
  /** Validate and store the renderer's bounds for the active view; throws on invalid input. */
  setBounds?(bounds: unknown): void;
  /** Whether bounds were set; show() requires them. Defaults to true. */
  hasBounds?(): boolean;
  now?: () => number;
  pollMs?: number;
  navigateTimeoutMs?: number;
}

export interface BrowserPoolBindOptions extends BrowserBindOptions {
  sessionId?: string | null;
  label?: string;
}

/** A run's handle on its slot. */
export interface BrowserPoolRunHost extends BrowserRunHost {
  readonly slotId: string;
  /** Attach the run's conversation (once known) and an updated label. */
  setSession(sessionId: string | null, label?: string): void;
}

export const BROWSER_POOL_LIMITS = Object.freeze({
  maxSlots: 8,
  label: 80,
  sessionId: 128,
  slotId: 128,
});

export const PRIMARY_SLOT_ID = "primary";
const PRIMARY_LABEL = "Browser";
const RUN_LABEL = "Chat browser";

interface Slot {
  id: string;
  kind: BrowserSlotKind;
  label: string;
  sessionId: string | null;
  runId: string | null;
  endRun?: () => void;
  adapter: BrowserSlotAdapter;
  agent: BrowserAgent;
  /** When the slot last became idle, for reaping. */
  idleSince: number;
  destroyed: boolean;
}

/** A single-line label: no control characters, at most 80 characters. */
export function browserSlotLabel(value: unknown, fallback = RUN_LABEL): string {
  if (typeof value !== "string") return fallback;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  const label = chars.length > BROWSER_POOL_LIMITS.label ? chars.slice(0, BROWSER_POOL_LIMITS.label - 1).join("").trimEnd() + "…" : text;
  return label || fallback;
}

function sessionIdOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= BROWSER_POOL_LIMITS.sessionId ? value : null;
}

function clip(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/**
 * The workbench browser for concurrent conversations. The `primary` slot is
 * the user's browser and the first native run's; each further concurrent run
 * gets its own slot. Only the active slot is ever visible; the others keep a
 * default viewport so agents act on them in the background.
 */
export class BrowserPool {
  readonly concurrent = true;
  private readonly slots = new Map<string, Slot>();
  private activeSlotId = PRIMARY_SLOT_ID;
  private visible = false;
  private destroyed = false;
  private readonly maxSlots: number;
  private readonly now: () => number;

  constructor(private readonly options: BrowserPoolOptions) {
    const max = Math.floor(Number(options.maxSlots ?? BROWSER_POOL_LIMITS.maxSlots));
    this.maxSlots = Number.isFinite(max) ? Math.max(1, Math.min(32, max)) : BROWSER_POOL_LIMITS.maxSlots;
    this.now = options.now ?? Date.now;
  }

  /** Number of open slots, the primary included. */
  get size() { return this.slots.size; }

  private changed() {
    try { this.options.onChange?.(); } catch { /* state updates never fail an action */ }
  }

  private alive() {
    if (this.destroyed) throw new Error("The workbench browser was closed.");
  }

  private createSlot(id: string, kind: BrowserSlotKind, label: string): Slot {
    const pool = this;
    let slot: Slot | undefined;
    const adapter = this.options.createSlot({
      id, kind,
      onChange: () => { if (slot && !slot.destroyed) pool.changed(); },
      isVisible: () => Boolean(slot && !slot.destroyed && pool.visible && pool.activeSlotId === id),
      isActive: () => Boolean(slot && !slot.destroyed && pool.activeSlotId === id),
    });
    const agent = new BrowserAgent({ page: adapter.page, onChange: () => { if (slot && !slot.destroyed) pool.changed(); },
      now: this.options.now, pollMs: this.options.pollMs, navigateTimeoutMs: this.options.navigateTimeoutMs });
    slot = { id, kind, label, sessionId: null, runId: null, adapter, agent, idleSince: this.now(), destroyed: false };
    this.slots.set(id, slot);
    return slot;
  }

  private primary(): Slot {
    this.alive();
    return this.slots.get(PRIMARY_SLOT_ID) ?? this.createSlot(PRIMARY_SLOT_ID, "primary", PRIMARY_LABEL);
  }

  private active(): Slot {
    const slot = this.slots.get(this.activeSlotId);
    if (slot) return slot;
    this.activeSlotId = PRIMARY_SLOT_ID;
    return this.primary();
  }

  private destroySlot(slot: Slot) {
    if (slot.destroyed) return;
    slot.destroyed = true;
    slot.runId = null;
    const endRun = slot.endRun;
    slot.endRun = undefined;
    try { endRun?.(); } catch { /* slot is already tearing down */ }
    this.slots.delete(slot.id);
    try { slot.adapter.destroy(); } catch { /* the view may already be gone with its window */ }
  }

  /** Show the active slot when the window shows the Browser tab. */
  private present(slot: Slot) {
    if (!this.visible) return;
    slot.adapter.ensureView();
    slot.adapter.setVisible(true);
    slot.adapter.layout();
  }

  /** Free one idle run slot: background ones first, oldest first. */
  private reapIdle(): boolean {
    const idle = [...this.slots.values()].filter((slot) => slot.kind === "run" && slot.runId === null)
      .sort((a, b) => Number(a.id === this.activeSlotId) - Number(b.id === this.activeSlotId) || a.idleSince - b.idleSince);
    const victim = idle[0];
    if (!victim) return false;
    const wasActive = victim.id === this.activeSlotId;
    if (wasActive) this.activeSlotId = PRIMARY_SLOT_ID;
    this.destroySlot(victim);
    if (wasActive) this.present(this.primary());
    return true;
  }

  /**
   * Give a run its own slot: the primary while no run holds it, otherwise a
   * new `run:<runId>` slot. Returns undefined when every slot belongs to a
   * running conversation.
   */
  bind(runId: string, options: BrowserPoolBindOptions = {}): BrowserPoolRunHost | undefined {
    if (this.destroyed || typeof runId !== "string" || !runId || runId.length > BROWSER_POOL_LIMITS.slotId - 4) return undefined;
    const primary = this.primary();
    let slot: Slot;
    if (primary.runId === null) slot = primary;
    else {
      const id = `run:${runId}`;
      if (this.slots.has(id) || primary.runId === runId) return undefined;
      if (this.slots.size >= this.maxSlots && !this.reapIdle()) return undefined;
      slot = this.createSlot(id, "run", RUN_LABEL);
    }
    slot.runId = runId;
    slot.sessionId = sessionIdOf(options.sessionId);
    slot.label = browserSlotLabel(options.label, slot.kind === "primary" ? PRIMARY_LABEL : RUN_LABEL);
    const pool = this;
    // Screenshots need this run's slot to be the one the Browser tab shows;
    // the page's own `visible` state covers the tab being hidden.
    const inner = slot.agent.bind(runId, {
      ...(options.preview ? { preview: options.preview } : {}),
      isCurrent: () => (options.isCurrent ? options.isCurrent() : true) && !slot.destroyed && pool.activeSlotId === slot.id,
    });
    let ended = false;
    slot.endRun = () => {
      if (ended) return;
      ended = true;
      inner.end();
    };
    const host: BrowserPoolRunHost = {
      runId,
      slotId: slot.id,
      execute(name, args, context) {
        if (ended || slot.destroyed || slot.runId !== runId) {
          return Promise.reject(new Error("This run no longer controls the workbench browser."));
        }
        return inner.execute(name, args, context);
      },
      setSession(sessionId, label) {
        if (ended || slot.destroyed || slot.runId !== runId) return;
        slot.sessionId = sessionIdOf(sessionId);
        if (label !== undefined) slot.label = browserSlotLabel(label, slot.kind === "primary" ? PRIMARY_LABEL : RUN_LABEL);
        pool.changed();
      },
      end() {
        if (ended) return;
        ended = true;
        slot.endRun = undefined;
        inner.end();
        pool.release(slot, runId);
      },
    };
    this.changed();
    return host;
  }

  private release(slot: Slot, runId: string) {
    if (slot.destroyed || slot.runId !== runId) return;
    slot.runId = null;
    slot.idleSince = this.now();
    if (slot.kind === "primary") {
      // The page stays open for the user; the tab is the plain browser again.
      slot.label = PRIMARY_LABEL;
      slot.sessionId = null;
    } else if (slot.id !== this.activeSlotId) {
      this.destroySlot(slot);
    }
    // An active run slot stays as an idle, inspectable tab until the user
    // switches away, closes it, or a new run needs the room.
    this.changed();
  }

  /** Show another slot in the Browser tab. Leaving an idle run slot closes it. */
  selectSlot(slotId: string): BrowserPoolState {
    this.alive();
    if (typeof slotId !== "string" || !slotId.length || slotId.length > BROWSER_POOL_LIMITS.slotId) {
      throw new Error("Choose a browser session.");
    }
    const next = slotId === PRIMARY_SLOT_ID ? this.primary() : this.slots.get(slotId);
    if (!next) throw new Error("Browser session not found.");
    const previous = this.active();
    if (previous.id !== next.id) {
      this.activeSlotId = next.id;
      if (previous.kind === "run" && previous.runId === null) this.destroySlot(previous);
      else {
        previous.adapter.setVisible(false);
        previous.adapter.layout();
      }
    }
    this.present(next);
    this.changed();
    return this.getState();
  }

  /** Close an idle run slot. The primary and slots of running conversations stay. */
  closeSlot(slotId: string): BrowserPoolState {
    this.alive();
    if (typeof slotId !== "string" || !slotId.length || slotId.length > BROWSER_POOL_LIMITS.slotId) {
      throw new Error("Choose a browser session.");
    }
    if (slotId === PRIMARY_SLOT_ID) throw new Error("The main browser cannot be closed.");
    const slot = this.slots.get(slotId);
    if (!slot) throw new Error("Browser session not found.");
    if (slot.runId !== null) throw new Error("A running conversation uses this browser session. Stop the run first.");
    const wasActive = slot.id === this.activeSlotId;
    this.destroySlot(slot);
    if (wasActive) {
      this.activeSlotId = PRIMARY_SLOT_ID;
      this.present(this.primary());
    }
    this.changed();
    return this.getState();
  }

  show(bounds?: unknown): BrowserPoolState {
    this.alive();
    if (bounds !== undefined) this.setBounds(bounds);
    if (this.options.hasBounds && !this.options.hasBounds()) throw new Error("Set the browser bounds before showing it.");
    this.visible = true;
    this.present(this.active());
    this.changed();
    return this.getState();
  }

  hide(): BrowserPoolState {
    this.visible = false;
    if (!this.destroyed) {
      for (const slot of this.slots.values()) slot.adapter.setVisible(false);
    }
    this.changed();
    return this.getState();
  }

  setBounds(bounds: unknown): void {
    this.alive();
    this.options.setBounds?.(bounds);
    this.active().adapter.layout();
  }

  /** Re-apply the active slot's bounds (window resize, zoom). */
  layout(): void {
    if (this.destroyed) return;
    this.slots.get(this.activeSlotId)?.adapter.layout();
  }

  async navigate(url: string): Promise<BrowserPoolState> {
    this.alive();
    await this.active().adapter.navigate(url);
    if (this.destroyed) return this.getState();
    this.changed();
    return this.getState();
  }

  back(): BrowserPoolState {
    this.alive();
    this.active().adapter.back();
    return this.getState();
  }

  forward(): BrowserPoolState {
    this.alive();
    this.active().adapter.forward();
    return this.getState();
  }

  reload(): BrowserPoolState {
    this.alive();
    this.active().adapter.reload();
    return this.getState();
  }

  getState(): BrowserPoolState {
    if (this.destroyed) {
      return { visible: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null,
        httpStatus: null, agent: null, activeSlotId: PRIMARY_SLOT_ID, slots: [] };
    }
    const active = this.active();
    const page = active.adapter.getState();
    const slots = [...this.slots.values()].map((slot): BrowserSlotSummary => {
      const state = slot === active ? page : slot.adapter.getState();
      return { id: slot.id, kind: slot.kind, label: slot.label, sessionId: slot.sessionId, runId: slot.runId,
        url: clip(state.url, 2048), title: clip(state.title, 300), loading: Boolean(state.loading), active: slot === active };
    });
    return {
      visible: this.visible,
      url: page.url, title: page.title, loading: page.loading, canGoBack: page.canGoBack, canGoForward: page.canGoForward,
      error: page.error ?? null, httpStatus: page.httpStatus ?? null,
      agent: active.agent.agentState(),
      activeSlotId: active.id,
      slots,
    };
  }

  /** Close every slot. Later calls fail and later binds return undefined. */
  destroyAll(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    for (const slot of [...this.slots.values()]) this.destroySlot(slot);
    this.activeSlotId = PRIMARY_SLOT_ID;
  }
}
