// Live workspace and Git change notifications for the workbench.
//
// One non-recursive fs.watch per real directory, never through a symlink,
// skipping protected and generated folders, capped at `maxDirectories`.
// Bursts are coalesced into one event. Payloads carry workspace-relative
// paths only; clients refetch the tree and Git status themselves.
import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { WORKBENCH_EXCLUDED_DIRS, type PathDenied } from "./workbench.js";

export const WATCH_LIMITS = Object.freeze({
  /** Directories watched per workspace. Beyond it, folders are not watched and `limited` is set. */
  maxDirectories: 2000,
  /** Quiet time before a burst is delivered. */
  debounceMs: 250,
  /** Longest a continuous burst is held back. */
  maxDelayMs: 1000,
  /** Paths listed per event; beyond it `overflow` is set and lists are cut. */
  maxPathsPerEvent: 200,
  /** Concurrent event streams per desktop server. */
  maxStreams: 8,
  /** Keep-alive interval for open streams. */
  pingMs: 25_000,
});

export type WatchEvent =
  | { type: "workspace_changed"; directories: string[]; paths: string[]; overflow: boolean }
  | { type: "git_changed" }
  | { type: "watch_status"; watchedDirectories: number; limited: boolean; degraded: boolean }
  | { type: "closed"; reason: "workspace_removed" | "shutdown" | "project_removed" | "workspace_changed" };

export interface WatcherOptions {
  maxDirectories?: number;
  debounceMs?: number;
  maxDelayMs?: number;
  maxPathsPerEvent?: number;
  /** Absolute Git directory to watch for index, HEAD and branch changes. */
  gitDirectory?: string | null;
}

const toRelative = (root: string, absolute: string) => path.relative(root, absolute).split(path.sep).join("/");
const CONTROL = /[\u0000-\u001f\u007f]/;

export class WorkspaceWatcher {
  readonly root: string;
  private readonly isDenied: PathDenied;
  private readonly options: Required<Omit<WatcherOptions, "gitDirectory">> & { gitDirectory: string | null };
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly gitWatchers: FSWatcher[] = [];
  private readonly listeners = new Set<(event: WatchEvent) => void>();
  private directories = new Set<string>();
  private paths = new Set<string>();
  private git = false;
  private timer: NodeJS.Timeout | undefined;
  private firstPending = 0;
  private closed = false;
  limited = false;
  degraded = false;

  constructor(root: string, isDenied: PathDenied, options: WatcherOptions = {}) {
    this.root = root;
    this.isDenied = isDenied;
    this.options = {
      maxDirectories: options.maxDirectories ?? WATCH_LIMITS.maxDirectories,
      debounceMs: options.debounceMs ?? WATCH_LIMITS.debounceMs,
      maxDelayMs: options.maxDelayMs ?? WATCH_LIMITS.maxDelayMs,
      maxPathsPerEvent: options.maxPathsPerEvent ?? WATCH_LIMITS.maxPathsPerEvent,
      gitDirectory: options.gitDirectory ?? null,
    };
  }

  get watchedDirectories(): number { return this.watchers.size; }
  get watchingGit(): boolean { return this.gitWatchers.length > 0; }

  subscribe(listener: (event: WatchEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async start(): Promise<void> {
    await this.addTree(this.root);
    if (!this.watchers.has(this.root)) throw new Error("The workspace folder cannot be watched.");
    const gitDirectory = this.options.gitDirectory;
    if (gitDirectory) {
      for (const directory of [gitDirectory, path.join(gitDirectory, "refs", "heads")]) {
        try {
          const watcher = watch(directory, { persistent: false }, (_type, name) => {
            const file = name?.toString() ?? "";
            // The sandbox occupies `commondir` during a command (sandbox/git-redirects.ts). Neither is a change of the repository.
            if (!file.endsWith(".lock") && file !== "commondir") this.queue(undefined, undefined, true);
          });
          watcher.on("error", () => { watcher.close(); this.degrade(); });
          this.gitWatchers.push(watcher);
        } catch { /* refs/heads may not exist yet */ }
      }
    }
  }

  /** Paths that must never be watched or reported. */
  private skipped(absolute: string, name: string): boolean {
    return CONTROL.test(name) || WORKBENCH_EXCLUDED_DIRS.has(name) || this.isDenied(absolute);
  }

  /** Watch `start` and its real subdirectories breadth-first within the directory cap. */
  private async addTree(start: string): Promise<void> {
    const queue = [start];
    while (queue.length && !this.closed) {
      const directory = queue.shift()!;
      if (this.watchers.has(directory)) continue;
      if (this.watchers.size >= this.options.maxDirectories) { this.limit(); return; }
      if (!this.watchDirectory(directory)) continue;
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        // Dirent types come from lstat: symlinked folders are never entered.
        if (!entry.isDirectory()) continue;
        const child = path.join(directory, entry.name);
        if (!this.skipped(child, entry.name)) queue.push(child);
      }
    }
  }

  private watchDirectory(directory: string): boolean {
    try {
      const watcher = watch(directory, { persistent: false }, (_type, name) => this.onEvent(directory, name?.toString() ?? null));
      watcher.on("error", () => this.onError(directory));
      this.watchers.set(directory, watcher);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOSPC" || code === "EMFILE") this.limit(); // inotify or descriptor limit
      return false;
    }
  }

  private onEvent(directory: string, name: string | null): void {
    if (this.closed) return;
    if (name === null) { this.queue(toRelative(this.root, directory), undefined, true); return; }
    if (name === path.basename(directory)) {
      // Linux reports the deletion of a watched folder to its own watcher
      // under the folder's name. Tell that apart from a same-named child.
      void fs.lstat(directory).then(() => this.onChild(directory, name), () => this.onRemoved(directory));
      return;
    }
    this.onChild(directory, name);
  }

  private onChild(directory: string, name: string): void {
    if (this.closed) return;
    const absolute = path.join(directory, name);
    if (this.skipped(absolute, name)) return;
    this.queue(toRelative(this.root, directory), toRelative(this.root, absolute), true);
    void this.reconcile(absolute);
  }

  /** A watched folder disappeared; its parent's watcher reports the change itself. */
  private onRemoved(directory: string): void {
    if (this.closed) return;
    if (directory === this.root) this.close("workspace_removed");
    else void this.reconcile(directory);
  }

  /** Follow structural changes: watch new real directories, drop removed ones. */
  private async reconcile(absolute: string): Promise<void> {
    const info = await fs.lstat(absolute).catch(() => undefined);
    if (this.closed) return;
    if (info?.isDirectory()) {
      if (!this.watchers.has(absolute)) await this.addTree(absolute);
      return;
    }
    // Gone, replaced by a file, or replaced by a symlink: stop watching that subtree.
    for (const [directory, watcher] of this.watchers) {
      if (directory === absolute || directory.startsWith(absolute + path.sep)) {
        watcher.close();
        this.watchers.delete(directory);
      }
    }
  }

  private onError(directory: string): void {
    this.watchers.get(directory)?.close();
    this.watchers.delete(directory);
    if (directory !== this.root) { void this.reconcile(directory); return; }
    void fs.stat(this.root).then((info) => info.isDirectory(), () => false).then((exists) => {
      if (exists) this.degrade();
      else this.close("workspace_removed");
    });
  }

  private limit(): void {
    if (this.limited) return;
    this.limited = true;
    this.status();
  }

  private degrade(): void {
    if (this.degraded) return;
    this.degraded = true;
    this.status();
  }

  private status(): void {
    this.emit({ type: "watch_status", watchedDirectories: this.watchers.size, limited: this.limited, degraded: this.degraded });
  }

  private queue(directory: string | undefined, changed: string | undefined, git: boolean): void {
    if (directory !== undefined) this.directories.add(directory);
    if (changed !== undefined) this.paths.add(changed);
    if (git) this.git = true;
    const now = Date.now();
    if (!this.timer) this.firstPending = now;
    clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.options.debounceMs, this.firstPending + this.options.maxDelayMs - now));
    this.timer = setTimeout(() => this.flush(), wait);
  }

  /** Deliver the pending burst now. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const max = this.options.maxPathsPerEvent;
    if (this.directories.size || this.paths.size) {
      const directories = [...this.directories].sort();
      const paths = [...this.paths].sort();
      const overflow = directories.length > max || paths.length > max;
      this.emit({ type: "workspace_changed", directories: directories.slice(0, max), paths: paths.slice(0, max), overflow });
    }
    if (this.git) this.emit({ type: "git_changed" });
    this.directories = new Set();
    this.paths = new Set();
    this.git = false;
  }

  private emit(event: WatchEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** Stop every watcher and timer. Listeners receive a final `closed` event. */
  close(reason: Extract<WatchEvent, { type: "closed" }>["reason"] = "shutdown"): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const watcher of this.watchers.values()) watcher.close();
    for (const watcher of this.gitWatchers) watcher.close();
    this.watchers.clear();
    this.gitWatchers.length = 0;
    this.emit({ type: "closed", reason });
    this.listeners.clear();
  }

  get isClosed(): boolean { return this.closed; }
}

/** Shares one watcher per workspace and deny list among streams. */
export class WatcherRegistry {
  private readonly entries = new Map<string, { watcher: Promise<WorkspaceWatcher>; references: number }>();
  streams = 0;

  async acquire(key: string, create: () => Promise<WorkspaceWatcher>): Promise<{ watcher: WorkspaceWatcher; release(): void }> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { watcher: create(), references: 0 };
      this.entries.set(key, entry);
      entry.watcher.catch(() => this.entries.delete(key));
    }
    entry.references++;
    let watcher: WorkspaceWatcher;
    try { watcher = await entry.watcher; }
    catch (error) { entry.references--; throw error; }
    if (watcher.isClosed) {
      // It closed itself (for example the folder was removed); start a fresh one.
      if (this.entries.get(key) === entry) this.entries.delete(key);
      return this.acquire(key, create);
    }
    let released = false;
    return {
      watcher,
      release: () => {
        if (released) return;
        released = true;
        const current = this.entries.get(key);
        if (current !== entry) return;
        if (--entry!.references <= 0 || watcher.isClosed) {
          this.entries.delete(key);
          watcher.close();
        }
      },
    };
  }

  get size(): number { return this.entries.size; }

  async closeAll(reason: Extract<WatchEvent, { type: "closed" }>["reason"]): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) (await entry.watcher.catch(() => undefined))?.close(reason);
  }
}
