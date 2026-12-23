// A pool of workbench browser slots, so concurrent native runs each get their
// own page. Like agent.ts it has no Electron imports: src/electron/browser-view.ts supplies one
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
  /** The project the slot's page belongs to, when known. */
  projectId: string | null;
  /** The run that controls this slot, or null when idle. */
  runId: string | null;
  url: string;
  title: string;
  loading: boolean;
  /** True for the slot the Browser tab shows. */
  active: boolean;
  /** True once a run used the slot's browser tools, the user navigated it, or it has a page. */
  used: boolean;
  /** True while a run's browser agent controls the slot. */
  agentActive: boolean;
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
  projectId?: string | null;
  label?: string;
}

/** Where the user was when they navigated from the address bar. */
export interface BrowserNavigationContext {
  projectId?: string | null;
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
  projectId: 128,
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
  projectId: string | null;
  runId: string | null;
  endRun?: () => void;
  adapter: BrowserSlotAdapter;
  agent: BrowserAgent;
  /** When the slot last became idle, for reaping. */
  idleSince: number;
  /** Set once a browser tool ran, the user navigated, or the page had a URL. */
  used: boolean;
  /** Set once the currently bound run executed a browser tool or user navigation occurred during it. */
  runUsed: boolean;
  /** Saved owner before an unrelated run borrows the slot without using the browser. */
  priorOwner?: { sessionId: string | null; projectId: string | null; label: string; used: boolean };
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

function idOf(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

const sessionIdOf = (value: unknown) => idOf(value, BROWSER_POOL_LIMITS.sessionId);
const projectIdOf = (value: unknown) => idOf(value, BROWSER_POOL_LIMITS.projectId);

/** Check a navigation context that crossed the IPC boundary; throws on anything malformed. */
export function browserNavigationContext(value: unknown): BrowserNavigationContext | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid browser navigation context.");
  const { projectId, sessionId, label } = value as Record<string, unknown>;
  for (const [id, max] of [[projectId, BROWSER_POOL_LIMITS.projectId], [sessionId, BROWSER_POOL_LIMITS.sessionId]] as const) {
    if (id !== undefined && id !== null && !idOf(id, max)) throw new Error("Invalid browser navigation context.");
  }
  if (label !== undefined && typeof label !== "string") throw new Error("Invalid browser navigation context.");
  return { projectId: projectIdOf(projectId), sessionId: sessionIdOf(sessionId),
    ...(label === undefined ? {} : { label: browserSlotLabel(label) }) };
}

/** Slots without a project belong to every project. */
function sameProject(a: string | null, b: string | null): boolean {
  return !a || !b || a === b;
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
  private tabs = 0;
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
    slot = { id, kind, label, sessionId: null, projectId: null, runId: null, adapter, agent, idleSince: this.now(), used: false, runUsed: false, destroyed: false };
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

  private hasPageUrl(slot: Slot): boolean {
    const url = slot.adapter.getState().url;
    return Boolean(url && url !== "about:blank");
  }

  /** Whether the slot shows something worth keeping: tool use, a navigation or a page. */
  private hasContent(slot: Slot): boolean {
    if (!slot.used && this.hasPageUrl(slot)) slot.used = true;
    return slot.used;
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

  /** True while a run from another project borrows the idle primary without having used it yet. */
  private isForeignBorrow(slot: Slot): boolean {
    return Boolean(slot.kind === "primary" && slot.runId !== null && !slot.runUsed && slot.priorOwner &&
      slot.priorOwner.projectId !== null && slot.projectId !== null && slot.priorOwner.projectId !== slot.projectId &&
      (slot.priorOwner.used || this.hasPageUrl(slot)));
  }

  /** Show the active slot when the window shows the Browser tab. */
  private present(slot: Slot) {
    if (!this.visible) return;
    if (this.isForeignBorrow(slot)) { slot.adapter.setVisible(false); return; }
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
   * An idle slot for a conversation: its own slot, so it stays on its page; then
   * the primary while it holds no other chat's or project's page; then a page the
   * user opened in this project; otherwise a new slot with `id`. At capacity an
   * idle slot is reaped or the idle primary taken over. Returns undefined when
   * every slot belongs to a running conversation.
   */
  private claimSlot(id: string, sessionId: string | null, projectId: string | null): Slot | undefined {
    const primary = this.primary();
    const idle = [...this.slots.values()].filter((slot) => slot.runId === null);
    const own = sessionId ? idle.find((slot) => slot.sessionId === sessionId) : undefined;
    if (own) return own;
    if (primary.runId === null && (this.maxSlots === 1 || !this.hasContent(primary) ||
        (!primary.sessionId && sameProject(primary.projectId, projectId)))) return primary;
    const opened = projectId ? idle.find((slot) => !slot.sessionId && slot.projectId === projectId) : undefined;
    if (opened) return opened;
    if (this.slots.has(id)) return undefined;
    if (this.slots.size < this.maxSlots || this.reapIdle()) return this.createSlot(id, "run", RUN_LABEL);
    return primary.runId === null ? primary : undefined;
  }

  /** Give a run a slot (see claimSlot), or undefined when none is free. */
  bind(runId: string, options: BrowserPoolBindOptions = {}): BrowserPoolRunHost | undefined {
    if (this.destroyed || typeof runId !== "string" || !runId || runId.length > BROWSER_POOL_LIMITS.slotId - 4) return undefined;
    const sid = sessionIdOf(options.sessionId);
    const pid = projectIdOf(options.projectId);
    for (const existing of this.slots.values()) {
      if (existing.runId === runId) return undefined;
    }
    const slot = this.claimSlot(`run:${runId}`, sid, pid);
    if (!slot) return undefined;
    const sameChat = sid !== null && slot.sessionId === sid;
    const hasPage = this.hasPageUrl(slot);
    slot.priorOwner = !sameChat && (slot.kind === "primary" || slot.used || hasPage)
      ? { sessionId: slot.sessionId, projectId: slot.projectId, label: slot.label, used: slot.used || hasPage }
      : undefined;
    slot.used = sameChat ? slot.used || hasPage : false;
    slot.runUsed = false;
    slot.runId = runId;
    slot.sessionId = sid;
    slot.projectId = pid ?? (sameChat ? slot.projectId : null);
    slot.label = browserSlotLabel(options.label, slot.kind === "primary" ? PRIMARY_LABEL : RUN_LABEL);
    const pool = this;
    let bound = slot;
    const bindAgent = (target: Slot) => target.agent.bind(runId, {
      ...(options.preview ? { preview: options.preview } : {}),
      // Screenshots need this run's slot to be the one the Browser tab shows;
      // the page's own `visible` state covers the tab being hidden.
      isCurrent: () => (options.isCurrent ? options.isCurrent() : true) && !target.destroyed && pool.activeSlotId === target.id,
    });
    let inner = bindAgent(bound);
    let ended = false;
    const wireEndRun = (target: Slot) => {
      target.endRun = () => {
        if (ended) return;
        ended = true;
        inner.end();
      };
    };
    wireEndRun(bound);
    const host: BrowserPoolRunHost = {
      runId,
      slotId: bound.id,
      execute(name, args, context) {
        if (ended || bound.destroyed || bound.runId !== runId) {
          return Promise.reject(new Error("This run no longer controls the workbench browser."));
        }
        // Clear another project's borrowed primary page only once this run actually uses the browser,
        // so non-browser runs still restore the prior owner cleanly on release().
        if (pool.isForeignBorrow(bound)) {
          const { sessionId, projectId, label } = bound;
          bound.endRun = undefined;
          inner.end();
          bound = pool.resetPrimary();
          bound.runId = runId;
          bound.sessionId = sessionId;
          bound.projectId = projectId;
          bound.label = label;
          inner = bindAgent(bound);
          wireEndRun(bound);
          if (pool.activeSlotId === bound.id) pool.present(bound);
        }
        // Mark the slot used before acting, so the session switcher sees it at once.
        bound.runUsed = true;
        const newlyUsed = !bound.used;
        bound.used = true;
        if (newlyUsed) pool.changed();
        return inner.execute(name, args, context);
      },
      setSession(sessionId, label) {
        if (ended || bound.destroyed || bound.runId !== runId) return;
        bound.sessionId = sessionIdOf(sessionId);
        if (label !== undefined) bound.label = browserSlotLabel(label, bound.kind === "primary" ? PRIMARY_LABEL : RUN_LABEL);
        pool.changed();
      },
      end() {
        if (ended) return;
        ended = true;
        bound.endRun = undefined;
        inner.end();
        pool.release(bound, runId);
      },
    };
    this.changed();
    return host;
  }

  private release(slot: Slot, runId: string) {
    if (slot.destroyed || slot.runId !== runId) return;
    slot.runId = null;
    slot.idleSince = this.now();
    const runUsed = slot.runUsed;
    const priorOwner = slot.priorOwner;
    slot.runUsed = false;
    slot.priorOwner = undefined;
    if (!runUsed && priorOwner) {
      // An unrelated run that never used the browser restores the prior owner/page
      // instead of claiming a manually loaded or previous chat's slot.
      slot.sessionId = priorOwner.sessionId;
      slot.projectId = priorOwner.projectId;
      slot.label = priorOwner.label;
      slot.used = priorOwner.used || this.hasPageUrl(slot);
    } else if (!this.hasContent(slot)) {
      if (slot.kind === "primary") {
        slot.label = PRIMARY_LABEL;
        slot.sessionId = null;
        slot.projectId = null;
      } else if (slot.id !== this.activeSlotId) {
        // A run that never used its browser leaves no empty background tab.
        this.destroySlot(slot);
      }
    }
    // A run slot with a page stays as its chat's idle, inspectable tab until
    // the user closes it or a new run needs the room.
    this.changed();
  }

  /** Show another slot in the Browser tab. Leaving an idle, unused run slot closes it. */
  selectSlot(slotId: string): BrowserPoolState {
    this.alive();
    if (typeof slotId !== "string" || !slotId.length || slotId.length > BROWSER_POOL_LIMITS.slotId) {
      throw new Error("Choose a browser session.");
    }
    const next = slotId === PRIMARY_SLOT_ID ? this.primary() : this.slots.get(slotId);
    if (!next) throw new Error("Browser session not found.");
    this.activate(next);
    this.changed();
    return this.getState();
  }

  private activate(next: Slot) {
    const previous = this.active();
    if (previous.id !== next.id) {
      this.activeSlotId = next.id;
      if (previous.kind === "run" && previous.runId === null && !this.hasContent(previous)) this.destroySlot(previous);
      else {
        previous.adapter.setVisible(false);
        previous.adapter.layout();
      }
    }
    this.present(next);
  }

  private resetPrimary(): Slot {
    const existing = this.slots.get(PRIMARY_SLOT_ID);
    if (existing) this.destroySlot(existing);
    // The blank primary keeps its place as the first tab.
    const others = [...this.slots.values()];
    this.slots.clear();
    const blank = this.createSlot(PRIMARY_SLOT_ID, "primary", PRIMARY_LABEL);
    for (const other of others) this.slots.set(other.id, other);
    return blank;
  }

  /**
   * Close an idle slot. The primary cannot go away: closing it drops its page and
   * owner and leaves a blank one, so there must be something to drop. Slots of
   * running conversations stay.
   */
  closeSlot(slotId: string): BrowserPoolState {
    this.alive();
    if (typeof slotId !== "string" || !slotId.length || slotId.length > BROWSER_POOL_LIMITS.slotId) {
      throw new Error("Choose a browser session.");
    }
    const isPrimary = slotId === PRIMARY_SLOT_ID;
    const slot = isPrimary ? this.primary() : this.slots.get(slotId);
    if (!slot) throw new Error("Browser session not found.");
    if (isPrimary && (slot.runId !== null || !(this.hasContent(slot) || slot.sessionId))) {
      throw new Error("The main browser cannot be closed.");
    }
    if (slot.runId !== null) throw new Error("A running conversation uses this browser session. Stop the run first.");
    const wasActive = slot.id === this.activeSlotId;
    if (isPrimary) this.resetPrimary();
    else this.destroySlot(slot);
    if (wasActive) {
      // Stay in the closed tab's project: a tab with a page before a blank primary,
      // and the primary before another project's tab.
      const primary = this.primary();
      const related = [...this.slots.values()].filter((other) => sameProject(other.projectId, slot.projectId));
      const next = !isPrimary && related.includes(primary) ? primary
        : related.filter((other) => other !== primary).at(-1) ?? primary;
      this.activeSlotId = next.id;
      this.present(next);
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

  /**
   * Load an address-bar URL in the active slot. When that slot belongs to another
   * project than `context`, the URL opens in a slot of the user's project instead.
   */
  async navigate(url: string, context: BrowserNavigationContext = {}): Promise<BrowserPoolState> {
    this.alive();
    const pid = projectIdOf(context.projectId);
    const sid = sessionIdOf(context.sessionId);
    let target = this.active();
    const foreign = !sameProject(target.projectId, pid);
    if (foreign) {
      const claimed = this.claimSlot(`tab:${++this.tabs}`, sid, pid);
      if (!claimed) throw new Error("Every browser session belongs to a running conversation. Stop a run first.");
      target = claimed;
    }
    const fresh = !this.hasContent(target);
    try {
      await target.adapter.navigate(url);
    } catch (error) {
      // A refused address leaves no empty tab behind.
      if (foreign && target.kind === "run" && target.runId === null && !this.hasContent(target)) {
        this.destroySlot(target);
        this.changed();
      }
      throw error;
    }
    if (this.destroyed || target.destroyed) return this.getState();
    if (target.runId === null) {
      const takeover = foreign && !sameProject(target.projectId, pid);
      if (takeover || (!target.sessionId && (sid || fresh))) {
        target.sessionId = sid;
        target.label = browserSlotLabel(context.label, PRIMARY_LABEL);
      }
      target.projectId = takeover ? pid : target.projectId ?? pid;
    } else target.runUsed = true;
    target.used = true;
    if (foreign) this.activate(target);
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
    const blankPage = { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null, httpStatus: null };
    const active = this.active();
    const page = this.isForeignBorrow(active) ? blankPage : active.adapter.getState();
    const slots = [...this.slots.values()].map((slot): BrowserSlotSummary => {
      const state = this.isForeignBorrow(slot) ? blankPage : slot === active ? page : slot.adapter.getState();
      const pageHasUrl = Boolean(state.url && state.url !== "about:blank");
      if (slot.runId === null && pageHasUrl) slot.used = true;
      const used = slot.runId !== null ? slot.used : (slot.used || pageHasUrl);
      return { id: slot.id, kind: slot.kind, label: slot.label, sessionId: slot.sessionId, projectId: slot.projectId, runId: slot.runId,
        url: clip(state.url, 2048), title: clip(state.title, 300), loading: Boolean(state.loading), active: slot === active,
        used, agentActive: slot.agent.agentState() !== null };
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
