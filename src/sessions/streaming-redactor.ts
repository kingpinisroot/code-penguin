// PENGUIN: incremental redaction of streamed text.
// Redacting the whole accumulated text on every delta costs O(n^2) for long
// reasoning or answers. This redactor re-redacts only a sliding raw window and
// commits the stable prefix once a split provably cannot change the output.

export interface StreamingRedactorOptions {
  /** Redact a raw text. May withhold a trailing partial secret. */
  redact: (text: string) => string;
  /** Raw characters kept for re-redaction; at least the longest secret. Default 256. */
  lookback?: () => number;
}

export type StreamingRedactorUpdate =
  | { text: string; delta?: undefined; trim?: undefined }
  | { delta: string; trim?: number; text?: undefined };

const MIN_LOOKBACK = 256;
/** A window this many lookbacks long that cannot be split is treated as an unbroken secret. */
const HARD_WINDOW_LOOKBACKS = 8;
/** Characters outside token bodies that can isolate adjacent redactions inside `slide()`. */
const NON_TOKEN_BOUNDARY = /[^\w._~+/=-]/;
/** Characters that end every run an assigned-secret redaction swallows. */
const ASSIGNED_RUN_TERMINATOR = /[\s"',;]/;
const MAX_SLIDE_CANDIDATES = 8;

function suppressionTerminator(raw: string): RegExp {
  if (/(?:api[_-]?key|access[_-]?token|token|secret|password|passwd)\s{0,32}[=:]\s{0,32}["']?[^\s"',;]+$/i.test(raw)) {
    return ASSIGNED_RUN_TERMINATOR;
  }
  if (/bearer\s{1,32}[A-Za-z0-9._~+/=-]+$/i.test(raw)) {
    return /[^A-Za-z0-9._~+/=-]/;
  }
  if (/(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]+$/i.test(raw)) {
    return /[^A-Za-z0-9_-]/;
  }
  return ASSIGNED_RUN_TERMINATOR;
}

export class StreamingRedactor {
  private readonly redact: (text: string) => string;
  private readonly lookbackSource: () => number;
  private committed: string[] = [];
  private rawWindow = "";
  private lastWindowRedacted = "";
  private emittedAny = false;
  private lastRawSnapshot = "";
  /** Inside an unbroken redacted run that outgrew the window: drop raw text until the matching run ends. */
  private suppressUntil: RegExp | null = null;

  constructor(options: StreamingRedactorOptions) {
    this.redact = options.redact;
    this.lookbackSource = options.lookback ?? (() => MIN_LOOKBACK);
  }

  /** Forget all streamed text (a new response starts). */
  reset(): void {
    this.committed = [];
    this.rawWindow = "";
    this.lastWindowRedacted = "";
    this.emittedAny = false;
    this.lastRawSnapshot = "";
    this.suppressUntil = null;
  }

  /** Redacted text so far. */
  text(): string {
    return this.committed.join("") + this.lastWindowRedacted;
  }

  /**
   * Append raw text. Returns the first visible text as `{ text }`, then
   * `{ delta }` appends, or `{ text }` again when redaction changed text that
   * was already shown. Returns null when nothing visible changed.
   */
  push(delta: string): StreamingRedactorUpdate | null {
    if (!delta) return null;
    if (this.suppressUntil !== null) {
      const end = delta.search(this.suppressUntil);
      if (end < 0) return null;
      this.suppressUntil = null;
      delta = delta.slice(end);
    }
    this.rawWindow += delta;
    const redacted = this.redact(this.rawWindow);
    if (!this.emittedAny) {
      if (!redacted) return null;
      this.emittedAny = true;
      this.lastWindowRedacted = redacted;
      const text = this.text();
      this.slide();
      return { text };
    }
    if (redacted === this.lastWindowRedacted) {
      this.slide();
      return null;
    }
    if (redacted.startsWith(this.lastWindowRedacted)) {
      const out = redacted.slice(this.lastWindowRedacted.length);
      this.lastWindowRedacted = redacted;
      this.slide();
      return { delta: out };
    }
    // A later chunk altered text already shown in the active window: emit a bounded tail patch
    // once a prefix has already committed, avoiding O(n^2) full-text resends.
    const previous = this.lastWindowRedacted;
    this.lastWindowRedacted = redacted;
    if (this.committed.length > 0) {
      let common = 0;
      const limit = Math.min(previous.length, redacted.length);
      while (common < limit && previous[common] === redacted[common]) common++;
      if (common > 0) {
        const code = previous.charCodeAt(common - 1);
        if (code >= 0xd800 && code <= 0xdbff) common--;
      }
      const trim = previous.length - common;
      const delta = redacted.slice(common);
      this.slide();
      return { delta, ...(trim ? { trim } : {}) };
    }
    const text = this.text();
    this.slide();
    return { text };
  }

  /** Legacy cumulative snapshots: forward only the new suffix when possible. */
  pushSnapshot(full: string): StreamingRedactorUpdate | null {
    if (full === this.lastRawSnapshot) return null;
    if (full.startsWith(this.lastRawSnapshot)) {
      const delta = full.slice(this.lastRawSnapshot.length);
      this.lastRawSnapshot = full;
      return this.push(delta);
    }
    const shown = this.emittedAny;
    this.reset();
    this.lastRawSnapshot = full;
    const update = this.push(full);
    return update ?? (shown ? { text: "" } : null);
  }

  private lookback(): number {
    const value = this.lookbackSource();
    return Number.isFinite(value) ? Math.max(MIN_LOOKBACK, Math.floor(value)) : MIN_LOOKBACK;
  }

  /**
   * Commit the start of the window when redacting both parts separately gives
   * exactly the redacted window, so no secret or pattern spans the cut.
   */
  private slide(): void {
    const lookback = this.lookback();
    const raw = this.rawWindow;
    if (raw.length <= lookback * 2) return;
    const target = raw.length - lookback;
    const minCut = Math.floor(lookback / 2);
    const candidates = new Set<number>();
    const space = raw.lastIndexOf(" ", target);
    const newline = raw.lastIndexOf("\n", target);
    const boundary = Math.max(space, newline);
    if (boundary > minCut) candidates.add(boundary + 1);
    for (let index = target - 1; index > minCut && candidates.size < MAX_SLIDE_CANDIDATES - 2; index--) {
      if (NON_TOKEN_BOUNDARY.test(raw[index]!)) candidates.add(index + 1);
    }
    candidates.add(target);
    candidates.add(Math.floor(target / 2));
    for (let cut of candidates) {
      const code = raw.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
      if (cut <= 0 || cut >= raw.length) continue;
      const left = this.redact(raw.slice(0, cut));
      const right = this.redact(raw.slice(cut));
      if (left + right !== this.lastWindowRedacted) continue;
      this.committed.push(left);
      this.rawWindow = raw.slice(cut);
      this.lastWindowRedacted = right;
      return;
    }
    if (raw.length > lookback * HARD_WINDOW_LOOKBACKS && this.lastWindowRedacted.endsWith("[redacted]")) {
      // An unbroken credential-like run longer than the window: everything shown so far is
      // final, and the rest of the run stays hidden until a character ends that pattern.
      this.committed.push(this.lastWindowRedacted);
      this.rawWindow = "";
      this.lastWindowRedacted = "";
      this.suppressUntil = suppressionTerminator(raw);
    }
  }
}
