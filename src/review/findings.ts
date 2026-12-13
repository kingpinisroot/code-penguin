// PENGUIN: review findings protocol, validation and bounds.
//
// The reviewer reports each finding on its own output line:
//   FINDING {"path": "...", "diff": "unstaged", "side": "new", "startLine": 3, ...}
// and ends with:
//   REVIEW_COMPLETE {"summary": "..."}
// Lines are parsed while the model streams and again when its message is
// committed. Every finding is validated against the reviewed changeset
// (path, patch, side and hunk lines), bounded and redacted before it is
// accepted. Nothing the model writes is trusted.
import { createHash } from "node:crypto";
import { redactChangeText } from "../core/changes.js";

export const REVIEW_LIMITS = Object.freeze({
  /** Files given to the reviewer. */
  maxFiles: 100,
  /** Patch text given to the reviewer. */
  maxPatchBytes: 192 * 1024,
  maxFindings: 50,
  /** Serialized accepted findings per review. */
  maxFindingBytes: 40 * 1024,
  /** Longest reviewer output line considered. */
  maxLineBytes: 16 * 1024,
  maxRejectedEvents: 50,
  maxActivityEvents: 200,
  maxTurns: 16,
  timeoutMs: 10 * 60 * 1000,
  maxFocusChars: 4000,
  /** Reviews returned by GET /api/review. */
  maxSavedReviews: 20,
  /** Newest reviews per chat that keep their findings in storage. */
  maxReviewsWithFindings: 10,
});

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = typeof SEVERITIES[number];

export const TEXT_LIMITS = Object.freeze({ title: 200, scenario: 1200, suggestedFix: 1200, summary: 1000 });

export interface Finding {
  id: string;
  path: string;
  diff: "staged" | "unstaged";
  side: "new" | "old";
  startLine: number;
  endLine: number;
  severity: Severity;
  cwe: string | null;
  title: string;
  scenario: string;
  suggestedFix: string | null;
  redacted: boolean;
}

export type RejectReason = "invalid_json" | "invalid_field" | "unknown_file" | "file_not_reviewed" | "outside_diff"
  | "duplicate" | "too_large";

export interface Rejection { reason: RejectReason; field: string | null; path: string | null }

export interface LineRange { start: number; end: number }

/** Line ranges each hunk covers, per side, counting only lines present in the (possibly truncated) patch. */
export function hunkRanges(patch: string): { old: LineRange[]; new: LineRange[] } {
  const ranges = { old: [] as LineRange[], new: [] as LineRange[] };
  let columns = 0;
  let oldLine = 0;
  let newLine = 0;
  let current: { old: LineRange | null; new: LineRange | null } | undefined;
  const close = () => {
    if (current?.old) ranges.old.push(current.old);
    if (current?.new) ranges.new.push(current.new);
    current = undefined;
  };
  const extend = (side: "old" | "new", line: number) => {
    const range = current![side];
    if (range) range.end = line;
    else current![side] = { start: line, end: line };
  };
  for (const line of patch.split("\n")) {
    const header = /^(@{2,3}) (.*?) @{2,3}/.exec(line);
    if (header) {
      close();
      const starts = header[2].split(" ");
      const oldStart = /^-(\d+)/.exec(starts[0] ?? "");
      const newStart = /^\+(\d+)/.exec(starts.at(-1) ?? "");
      if (!newStart || (header[1].length === 2 && !oldStart)) { columns = 0; continue; }
      columns = header[1].length - 1;
      oldLine = Number(oldStart?.[1] ?? 0);
      newLine = Number(newStart[1]);
      current = { old: null, new: null };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\\") || line === "") continue;
    const prefix = line.slice(0, columns);
    if (prefix.length < columns || /[^ +-]/.test(prefix)) { close(); continue; }
    if (columns === 1) {
      if (prefix === " ") { extend("old", oldLine++); extend("new", newLine++); }
      else if (prefix === "-") extend("old", oldLine++);
      else extend("new", newLine++);
    } else if (!prefix.includes("-")) {
      // Combined diff: a line is in the result unless a parent column removed it.
      extend("new", newLine++);
    }
  }
  close();
  return ranges;
}

export interface ReviewPatch { ranges: { old: LineRange[]; new: LineRange[] } }

/** What the validator knows about one reviewed file. */
export interface ReviewTarget {
  path: string;
  conflicted: boolean;
  staged: ReviewPatch | null;
  unstaged: ReviewPatch | null;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(CONTROL, "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return undefined;
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}

function lineNumber(value: unknown): number | undefined {
  const number = typeof value === "string" && /^\d{1,7}$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(number) && (number as number) >= 1 && (number as number) <= 10_000_000 ? number as number : undefined;
}

function cweOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  const match = /^(?:CWE-)?(\d{1,5})$/i.exec(String(value).trim());
  return match ? `CWE-${Number(match[1])}` : undefined;
}

export function findingId(fingerprint: string, finding: Omit<Finding, "id" | "redacted" | "severity" | "cwe" | "scenario" | "suggestedFix">): string {
  const title = finding.title.toLowerCase().replace(/\s+/g, " ").trim();
  return `f_${createHash("sha256").update(JSON.stringify([fingerprint, finding.path, finding.diff, finding.side,
    finding.startLine, finding.endLine, title])).digest("hex").slice(0, 16)}`;
}

/**
 * Validate one parsed finding against the reviewed changeset. Returns the
 * normalized, redacted finding or the reason it was rejected.
 */
export function validateFinding(raw: unknown, fingerprint: string, targets: ReadonlyMap<string, ReviewTarget>,
  skipped: ReadonlySet<string>): { finding: Finding } | { rejection: Rejection } {
  const reject = (reason: RejectReason, field: string | null = null, file: string | null = null) =>
    ({ rejection: { reason, field, path: file } });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("invalid_json");
  const input = raw as Record<string, unknown>;
  const rawPath = input.path ?? input.file;
  if (typeof rawPath !== "string" || !rawPath.trim()) return reject("invalid_field", "path");
  const file = rawPath.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const target = targets.get(file);
  // Only exact changeset paths are accepted; absolute, "..", protected and unknown paths never match.
  if (!target) return reject(skipped.has(file) ? "file_not_reviewed" : "unknown_file", null, skipped.has(file) ? file : null);

  const available = (["staged", "unstaged"] as const).filter((kind) => target[kind]);
  let diff = input.diff;
  if (diff === undefined || diff === null) {
    if (available.length !== 1) return reject("invalid_field", "diff", file);
    diff = available[0];
  }
  if ((diff !== "staged" && diff !== "unstaged") || !target[diff]) return reject("invalid_field", "diff", file);
  const patch = target[diff]!;

  let side = input.side;
  if (side === undefined || side === null) side = patch.ranges.new.length || target.conflicted ? "new" : "old";
  if ((side !== "new" && side !== "old") || (target.conflicted && side !== "new")) return reject("invalid_field", "side", file);

  const startLine = lineNumber(input.startLine ?? input.line);
  if (startLine === undefined) return reject("invalid_field", "startLine", file);
  let endLine = input.endLine === undefined || input.endLine === null ? startLine : lineNumber(input.endLine);
  if (endLine === undefined || endLine < startLine) return reject("invalid_field", "endLine", file);
  const hunk = patch.ranges[side].find((range) => startLine >= range.start && startLine <= range.end);
  if (!hunk) return reject("outside_diff", null, file);
  endLine = Math.min(endLine, hunk.end);

  const severity = typeof input.severity === "string" ? input.severity.trim().toLowerCase() : undefined;
  if (!severity || !(SEVERITIES as readonly string[]).includes(severity)) return reject("invalid_field", "severity", file);
  const cwe = cweOf(input.cwe);
  if (cwe === undefined) return reject("invalid_field", "cwe", file);
  const title = text(input.title, TEXT_LIMITS.title);
  if (!title) return reject("invalid_field", "title", file);
  const scenario = text(input.scenario, TEXT_LIMITS.scenario);
  if (!scenario) return reject("invalid_field", "scenario", file);
  const rawFix = input.suggestedFix ?? input.fix;
  if (rawFix !== undefined && rawFix !== null && typeof rawFix !== "string") return reject("invalid_field", "suggestedFix", file);
  const suggestedFix = text(rawFix, TEXT_LIMITS.suggestedFix) ?? null;

  const masked = [title, scenario, suggestedFix ?? ""].map((value) => redactChangeText(value));
  const location = { path: file, diff, side, startLine, endLine, title } as const;
  return { finding: {
    id: findingId(fingerprint, location), path: file, diff, side, startLine, endLine, severity: severity as Severity, cwe,
    title: masked[0].text, scenario: masked[1].text, suggestedFix: suggestedFix === null ? null : masked[2].text,
    redacted: masked.some(({ redacted }) => redacted),
  } };
}

const FINDING_LINE = /^\s*(?:[-*>]\s+)?`*\s*FINDING:?\s+([\s\S]*?)\s*`*\s*$/;
const COMPLETE_LINE = /^\s*(?:[-*>]\s+)?`*\s*REVIEW_COMPLETE\b:?\s*([\s\S]*?)\s*`*\s*$/;

export interface CollectorEvents {
  onFinding(finding: Finding): void;
  onRejected(rejection: Rejection): void;
}

/** Turns streamed reviewer output into validated, bounded findings. */
export class FindingCollector {
  readonly findings: Finding[] = [];
  readonly rejected: { total: number; reasons: Partial<Record<RejectReason, number>> } = { total: 0, reasons: {} };
  findingsOmitted = 0;
  completed = false;
  summary: string | null = null;
  private bytes = 0;
  private readonly ids = new Set<string>();
  private buffer = "";
  private overflowing = false;
  /** Lines already handled while streaming the current message, by occurrence count. */
  private streamed = new Map<string, number>();

  constructor(private readonly fingerprint: string, private readonly targets: ReadonlyMap<string, ReviewTarget>,
    private readonly skipped: ReadonlySet<string>, private readonly events: CollectorEvents) {}

  /** Streamed text of the current assistant message. */
  delta(text: string): void {
    this.buffer += text;
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (this.relevant(line)) {
        const key = line.slice(0, 512);
        this.streamed.set(key, (this.streamed.get(key) ?? 0) + 1);
        this.line(line, this.overflowing);
      }
      this.overflowing = false;
    }
    if (Buffer.byteLength(this.buffer) > REVIEW_LIMITS.maxLineBytes) {
      // Keep only the start of an overlong line, enough to recognize and reject it.
      this.buffer = this.buffer.slice(0, 1024);
      this.overflowing = true;
    }
  }

  /** The committed assistant message; catches lines that were not streamed. */
  message(content: string): void {
    this.buffer = "";
    this.overflowing = false;
    // Streamed and committed copies of a line share their start; skip as many as were streamed.
    const committed = new Map<string, number>();
    for (const line of content.split("\n")) {
      if (!this.relevant(line)) continue;
      const key = line.slice(0, 512);
      const count = (committed.get(key) ?? 0) + 1;
      committed.set(key, count);
      if (count > (this.streamed.get(key) ?? 0)) this.line(line, false);
    }
    this.streamed = new Map();
  }

  private relevant(line: string): boolean {
    return line.includes("FINDING") || line.includes("REVIEW_COMPLETE");
  }

  private line(line: string, overflow: boolean): void {
    const tooLarge = overflow || Buffer.byteLength(line) > REVIEW_LIMITS.maxLineBytes;
    const complete = tooLarge ? undefined : COMPLETE_LINE.exec(line);
    if (complete) {
      this.completed = true;
      this.summary = summaryOf(complete[1]) ?? this.summary;
      return;
    }
    const match = FINDING_LINE.exec(tooLarge ? line.slice(0, 1024) : line);
    if (!match) return;
    if (tooLarge) return this.reject({ reason: "too_large", field: null, path: null });
    let parsed: unknown;
    try { parsed = JSON.parse(match[1]); }
    catch { return this.reject({ reason: "invalid_json", field: null, path: null }); }
    const result = validateFinding(parsed, this.fingerprint, this.targets, this.skipped);
    if ("rejection" in result) return this.reject(result.rejection);
    const { finding } = result;
    if (this.ids.has(finding.id)) return this.reject({ reason: "duplicate", field: null, path: finding.path });
    const size = Buffer.byteLength(JSON.stringify(finding));
    if (this.findings.length >= REVIEW_LIMITS.maxFindings || this.bytes + size > REVIEW_LIMITS.maxFindingBytes) {
      this.findingsOmitted++;
      return;
    }
    this.ids.add(finding.id);
    this.bytes += size;
    this.findings.push(finding);
    this.events.onFinding(finding);
  }

  private reject(rejection: Rejection): void {
    this.rejected.total++;
    this.rejected.reasons[rejection.reason] = (this.rejected.reasons[rejection.reason] ?? 0) + 1;
    this.events.onRejected(rejection);
  }
}

function summaryOf(rest: string): string | null {
  const value = rest.trim();
  if (!value) return null;
  let summary: unknown = value;
  if (value.startsWith("{")) {
    try { summary = (JSON.parse(value) as { summary?: unknown }).summary; }
    catch { summary = undefined; }
  }
  const clean = text(summary, TEXT_LIMITS.summary);
  return clean ? redactChangeText(clean).text : null;
}
