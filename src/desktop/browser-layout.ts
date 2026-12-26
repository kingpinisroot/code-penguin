// Geometry and ordering of the native browser view, shared by the renderer that measures it and the
// main process that places it. Pure. See "Bounds and layout" in WORKBENCH_CONTRACT.md.
import type { BrowserBounds } from "./browser-policy.js";

export type { BrowserBounds } from "./browser-policy.js";

export interface BrowserViewport { width: number; height: number }

/** Orders layout calls and tells what window size their bounds were measured in. */
export interface BrowserLayoutToken {
  /** One renderer's sequence. A reloaded renderer starts another. */
  epoch: string;
  /** Rises with every call of the epoch. */
  seq: number;
  /** `innerWidth` and `innerHeight` in CSS px. */
  viewport: BrowserViewport;
}

export interface LayoutClock {
  /** The token for the next show, hide or setBounds call. */
  next(viewport: BrowserViewport): BrowserLayoutToken;
  /** Starts a new epoch. */
  reset(epoch?: string): void;
}

const EPOCH_MAX_LENGTH = 64;
const VIEWPORT_MAX = 100_000;

const newEpoch = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export function createLayoutClock(epoch: string = newEpoch()): LayoutClock {
  let seq = 0;
  return {
    next: ({ width, height }) => ({ epoch, seq: ++seq, viewport: { width, height } }),
    reset(next = newEpoch()) {
      epoch = next;
      seq = 0;
    },
  };
}

/** Whether a call is newer than the last accepted one. Calls without a token always count. */
export function acceptsLayout(last: BrowserLayoutToken | null | undefined, incoming: BrowserLayoutToken | null | undefined): boolean {
  return !last || !incoming || incoming.epoch !== last.epoch || incoming.seq > last.seq;
}

/** Check a token that crossed the IPC boundary. Absent stays absent, anything malformed throws. */
export function parseLayoutToken(value: unknown): BrowserLayoutToken | undefined {
  if (value === undefined || value === null) return undefined;
  const { epoch, seq, viewport } = value as { [Key in keyof BrowserLayoutToken]?: unknown };
  const { width, height } = (viewport ?? {}) as { [Key in keyof BrowserViewport]?: unknown };
  const size = (side: unknown): side is number => typeof side === "number" && side >= 0 && side <= VIEWPORT_MAX;
  if (typeof epoch !== "string" || !epoch || epoch.length > EPOCH_MAX_LENGTH ||
      typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || !size(width) || !size(height)) {
    throw new Error("Invalid browser layout token.");
  }
  return { epoch, seq, viewport: { width, height } };
}

/**
 * Where a view belongs after the window changed size, until the renderer measures again. The dock
 * sits at the right edge with a fixed width, and what is below the view has a fixed height, so the
 * right and bottom insets and the top stay. The view never grows over the lower slot, and one that
 * no longer fits shrinks to nothing.
 */
export function reprojectBounds(bounds: BrowserBounds, from: BrowserViewport, to: BrowserViewport): BrowserBounds {
  const { x, y, width, height } = bounds;
  if (![from.width, from.height, to.width, to.height].every((side) => Number.isFinite(side) && side > 0)) return { x, y, width, height };
  // What would cross the left edge is cut off, so the right edge stays where it belongs.
  const left = x + (to.width - from.width);
  return {
    x: Math.max(0, left), y,
    width: Math.max(0, width + Math.min(0, left)),
    height: Math.max(0, height + (to.height - from.height)),
  };
}
