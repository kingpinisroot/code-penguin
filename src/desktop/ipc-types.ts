// The bridge that src/electron/preload.ts (built to dist/electron/preload.cjs)
// exposes to the renderer, and the main process (src/electron/main.ts) answers.
// Every Electron IPC contract the renderer uses is typed here. Browser method
// semantics are in WORKBENCH_CONTRACT.md.
import type { BrowserPoolState } from "../browser/pool.js";
import type { BrowserLayoutToken } from "./browser-layout.js";
import type { BrowserBounds } from "./browser-policy.js";
import type { FileActionResult } from "./file-actions.js";
import type { PastedImageError } from "./pasted-images.js";

/**
 * A value that claims to be a `T` but crossed a trust boundary: page scripts can
 * pass anything. Its fields stay unknown until a check narrows them.
 */
export type Untrusted<T> = { readonly [Key in keyof T]?: unknown } | null | undefined;

/** Native edit commands. The menu applies them to the focused element. */
export type ContextMenuEditRole = "cut" | "copy" | "paste" | "selectAll";

/** One native menu row. A custom row reports its `id` through `onContextMenuAction`. */
export type ContextMenuAction =
  | { role: ContextMenuEditRole }
  | { type: "separator" }
  | { id: string; label: string; disabled?: boolean };

/** A menu row before validation, with the fields of every kind of ContextMenuAction. */
export type UntrustedMenuAction = Untrusted<{ type: unknown; role: unknown; id: unknown; label: unknown; disabled: unknown }>;

/** `x` and `y` are CSS pixels in the renderer viewport. At most 20 actions, separators included. */
export interface ContextMenuOptions {
  x: number;
  y: number;
  actions: readonly ContextMenuAction[];
}

export type Unsubscribe = () => void;
export type SourceKind = "file" | "folder";

export interface WorkspaceFileRequest {
  projectId: string;
  /** Workspace-relative. */
  path: string;
  /** Chat ID. A worktree chat's files live in its worktree. */
  session?: string;
}

/** File actions never reject. Failures carry a message for the user. */
export interface WorkbenchBridge {
  revealFile(request: WorkspaceFileRequest): Promise<FileActionResult>;
  openFile(request: WorkspaceFileRequest): Promise<FileActionResult>;
}

/** Where the user is when they open an address. */
export interface BrowserNavigationContext {
  projectId?: string | null;
  sessionId?: string | null;
  label?: string;
}

/** The pool's state as the window reports it. */
export interface BrowserViewState extends BrowserPoolState {
  /** The last layout call the main process accepted from this renderer. Absent before the first one with a token. */
  layoutToken?: BrowserLayoutToken;
}

export interface BrowserBridge {
  /** The token orders `show`, `hide` and `setBounds`; a `show` or `setBounds` older than an accepted call does nothing. */
  show(bounds?: BrowserBounds, token?: BrowserLayoutToken): Promise<BrowserViewState>;
  hide(token?: BrowserLayoutToken): Promise<BrowserViewState>;
  setBounds(bounds: BrowserBounds, token?: BrowserLayoutToken): Promise<void>;
  navigate(url: string, context?: BrowserNavigationContext | null): Promise<BrowserViewState>;
  back(): Promise<BrowserViewState>;
  forward(): Promise<BrowserViewState>;
  reload(): Promise<BrowserViewState>;
  getState(): Promise<BrowserViewState>;
  select(slotId: string): Promise<BrowserViewState>;
  closeSlot(slotId: string): Promise<BrowserViewState>;
  onState(callback: (state: BrowserViewState) => void): Unsubscribe;
}

/** The run an OS notification or tray entry points to. */
export interface FocusRunTarget {
  kind: string;
  runId: string;
  sessionId: string | null;
  projectId: string | null;
}

export type ClipboardImageResult =
  | {
    ok: true;
    attachment: { name: string; path: string; kind: "file" };
    mimeType: string;
    size: number;
    /** From the PNG header; absent when the bytes are another image type. */
    width?: number;
    height?: number;
  }
  | {
    ok: false;
    code: PastedImageError["code"] | "busy" | "untrusted_sender";
    error: string;
  };

/** `window.penguinDesktop`. Absent when the UI runs in an ordinary browser. */
export interface PenguinDesktopBridge {
  chooseSources(kind: SourceKind, multiple?: boolean, defaultPath?: string): Promise<string[]>;
  copyCode(text: string): Promise<void>;
  readClipboardImage(): Promise<ClipboardImageResult>;
  /** Empty for a File that is not on disk. */
  getPathForFile(file: File): string;
  getPathsForFiles(files: Iterable<File> | ArrayLike<File>): string[];
  /** Resolves once the menu has closed. */
  showContextMenu(options: ContextMenuOptions): Promise<void>;
  onContextMenuAction(callback: (actionId: string) => void): Unsubscribe;
  onFocusRun(callback: (target: FocusRunTarget) => void): Unsubscribe;
  workbench: WorkbenchBridge;
  browser: BrowserBridge;
}

declare global {
  interface Window {
    penguinDesktop?: PenguinDesktopBridge;
  }
}
