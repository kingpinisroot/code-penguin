// Structured change artifacts for the built-in file-writing tools.
//
// Around a supported tool call the loop snapshots each target file, runs the
// tool, snapshots again and turns the difference into a bounded, redacted
// unified diff. Only writeFile, editFile and applyPatch are captured: they
// name every file they touch, so before/after snapshots are complete. Shell,
// MCP, subagent and external-runtime writes are not captured.
import fs from "node:fs/promises";
import path from "node:path";
import { resolveToolPath } from "../tools/fsutil.js";
import { redactSecretsInString } from "../sessions/index.js";
import { unifiedDiff } from "../util/diff.js";
import { relativeInside } from "../util/pathContainment.js";

export const CHANGE_ARTIFACT_VERSION = 1;
export const CHANGE_TOOLS: ReadonlySet<string> = new Set(["writeFile", "editFile", "applyPatch"]);

export const CHANGE_LIMITS = Object.freeze({
  /** Files described per tool call; the rest are counted in `omittedFiles`. */
  filesPerCall: 20,
  /** Larger files are listed without a patch (`omitted: "too_large"`). */
  snapshotMaxBytes: 1024 * 1024,
  /** Patch text kept per file. */
  patchMaxBytesPerFile: 16 * 1024,
  /** Patch text kept per tool call (one session event). */
  patchMaxBytesPerCall: 40 * 1024,
  /** Patch text kept across one agent run (one user turn). */
  patchMaxBytesPerRun: 256 * 1024,
  /** Patches are dropped once the session file reaches this size. */
  sessionSoftLimitBytes: 4 * 1024 * 1024,
  /** Edit distance before the diff falls back to one replaced block. */
  maxEdits: 2000,
});

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";
export type ChangeOmission = "binary" | "too_large" | "file_limit" | "call_limit" | "run_limit" | "session_limit" | "unreadable";

export interface ChangeFile {
  /** Workspace-relative path after the change, "/"-separated. */
  path: string;
  /** Source path of an applyPatch move; null otherwise. */
  previousPath: string | null;
  status: ChangeStatus;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** Unified diff (with ---/+++ headers), redacted; null when omitted. */
  patch: string | null;
  /** Why `patch` is null or cut short. */
  omitted: ChangeOmission | null;
  /** The patch was cut at the per-file limit. */
  truncated: boolean;
  /** Secret-looking values in the patch were masked. */
  redacted: boolean;
}

export interface ChangeArtifact {
  version: typeof CHANGE_ARTIFACT_VERSION;
  tool: "writeFile" | "editFile" | "applyPatch";
  toolCallId: string;
  files: ChangeFile[];
  /** Changed files beyond `filesPerCall`. */
  omittedFiles: number;
}

/** Shared across one agent run so the per-run patch budget holds. */
export interface ChangeBudget { remainingRunBytes: number }
export const newChangeBudget = (): ChangeBudget => ({ remainingRunBytes: CHANGE_LIMITS.patchMaxBytesPerRun });

interface Target { from: string; to: string }

/** Files a supported call will touch, from its arguments. */
export function changeTargets(tool: string, args: Record<string, unknown>): Target[] {
  if ((tool === "writeFile" || tool === "editFile") && typeof args.path === "string") return [{ from: args.path, to: args.path }];
  if (tool !== "applyPatch" || typeof args.patch !== "string") return [];
  const targets: Target[] = [];
  const lines = args.patch.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/\r$/, "");
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (!header) continue;
    const file = header[2].trim();
    const move = header[1] === "Update" ? /^\*\*\* Move to: (.+)$/.exec((lines[index + 1] ?? "").replace(/\r$/, "")) : null;
    targets.push({ from: file, to: move ? move[1].trim() : file });
  }
  return targets;
}

interface Snapshot {
  exists: boolean;
  text?: string;
  binary?: boolean;
  tooLarge?: boolean;
  unreadable?: boolean;
}

/** Workspace-relative "/" path, or undefined outside the workspace or through a symlink. */
async function relativeTarget(workspace: string, input: string): Promise<{ absolute: string; relative: string } | undefined> {
  try {
    const absolute = await resolveToolPath(workspace, input);
    const root = await fs.realpath(workspace).catch(() => path.resolve(workspace));
    const relative = relativeInside(root, absolute);
    if (!relative) return undefined;
    return { absolute, relative: relative.split(path.sep).join("/") };
  } catch {
    return undefined;
  }
}

async function snapshot(absolute: string, isDenied: (file: string) => boolean): Promise<Snapshot> {
  if (isDenied(absolute)) return { exists: true, unreadable: true };
  const info = await fs.lstat(absolute).catch(() => undefined);
  if (!info) return { exists: false };
  if (!info.isFile()) return { exists: true, unreadable: true };
  if (info.size > CHANGE_LIMITS.snapshotMaxBytes) return { exists: true, tooLarge: true };
  const bytes = await fs.readFile(absolute).catch(() => undefined);
  if (!bytes) return { exists: true, unreadable: true };
  if (bytes.includes(0)) return { exists: true, binary: true };
  try { return { exists: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
  catch { return { exists: true, binary: true }; }
}

export interface CapturedState { targets: Array<{ from?: { absolute: string; relative: string }; to?: { absolute: string; relative: string } }>; before: Map<string, Snapshot> }

/** Snapshot every target before the tool runs. */
export async function captureBefore(tool: string, args: Record<string, unknown>, workspace: string,
  isDenied: (file: string) => boolean): Promise<CapturedState | undefined> {
  if (!CHANGE_TOOLS.has(tool)) return undefined;
  const targets = await Promise.all(changeTargets(tool, args).map(async ({ from, to }) => ({
    from: await relativeTarget(workspace, from), to: await relativeTarget(workspace, to),
  })));
  const before = new Map<string, Snapshot>();
  for (const target of targets) {
    for (const side of [target.from, target.to]) {
      if (side && !before.has(side.relative)) before.set(side.relative, await snapshot(side.absolute, isDenied));
    }
  }
  return { targets, before };
}

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const TOKEN_PATTERNS = [
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ID
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
];

/** Mask secret-looking values in diff text. */
export function redactChangeText(text: string): { text: string; redacted: boolean } {
  let output = text.replace(PRIVATE_KEY, "[redacted private key]");
  for (const pattern of TOKEN_PATTERNS) output = output.replace(pattern, "[redacted]");
  output = redactSecretsInString(output);
  return { text: output, redacted: output !== text };
}

/** Cut at a line boundary so no partial (possibly half-redacted) line is kept. */
function cutToBytes(text: string, limit: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return text;
  let cut = buffer.subarray(0, limit).toString("utf8");
  if (cut.endsWith("�")) cut = cut.slice(0, -1);
  const newline = cut.lastIndexOf("\n");
  return newline >= 0 ? cut.slice(0, newline + 1) : "";
}

function describe(relative: string, previous: string | null, before: Snapshot | undefined, after: Snapshot,
  remaining: { call: number }, budget: ChangeBudget): ChangeFile | undefined {
  const existed = before?.exists ?? false;
  const status: ChangeStatus = previous ? "renamed" : !existed && after.exists ? "added" : existed && !after.exists ? "deleted" : "modified";
  const base = { path: relative, previousPath: previous, status, truncated: false, redacted: false };
  const binary = Boolean(before?.binary || after.binary);
  const blocked: ChangeOmission | null = binary ? "binary"
    : before?.tooLarge || after.tooLarge ? "too_large"
      : before?.unreadable || after.unreadable ? "unreadable" : null;
  if (blocked) return { ...base, additions: null, deletions: null, binary, patch: null, omitted: blocked };
  const oldText = existed ? before?.text ?? "" : "";
  const newText = after.exists ? after.text ?? "" : "";
  if (!previous && existed === after.exists && oldText === newText) return undefined; // no change
  const diff = unifiedDiff(oldText, newText, 3, CHANGE_LIMITS.maxEdits);
  const header = `--- ${existed ? `a/${previous ?? relative}` : "/dev/null"}\n+++ ${after.exists ? `b/${relative}` : "/dev/null"}\n`;
  const { text, redacted } = redactChangeText(header + diff.hunks);
  const counts = { additions: diff.additions, deletions: diff.deletions };
  const limit = Math.min(CHANGE_LIMITS.patchMaxBytesPerFile, remaining.call, budget.remainingRunBytes);
  const size = Buffer.byteLength(text);
  if (size <= limit) {
    remaining.call -= size;
    budget.remainingRunBytes -= size;
    return { ...base, ...counts, binary: false, patch: text, omitted: null, redacted };
  }
  const reason: ChangeOmission = limit === CHANGE_LIMITS.patchMaxBytesPerFile ? "file_limit"
    : limit === remaining.call ? "call_limit" : "run_limit";
  const cut = cutToBytes(text, limit);
  // Keep a partial patch only when it holds at least one hunk.
  const patch = cut.includes("\n@@") ? cut : null;
  const used = patch ? Buffer.byteLength(patch) : 0;
  remaining.call -= used;
  budget.remainingRunBytes -= used;
  return { ...base, ...counts, binary: false, patch, omitted: reason, truncated: patch !== null, redacted };
}

/** Compare against the post-tool state and build the artifact; undefined when nothing changed. */
export async function captureAfter(tool: string, toolCallId: string, state: CapturedState, isDenied: (file: string) => boolean,
  budget: ChangeBudget): Promise<ChangeArtifact | undefined> {
  const files: ChangeFile[] = [];
  let omittedFiles = 0;
  const remaining = { call: CHANGE_LIMITS.patchMaxBytesPerCall };
  const seen = new Set<string>();
  for (const { from, to } of state.targets) {
    if (!to || seen.has(to.relative)) continue;
    seen.add(to.relative);
    const moved = from && from.relative !== to.relative ? from : undefined;
    const after = await snapshot(to.absolute, isDenied);
    if (moved) {
      // A move whose source still exists did not happen.
      const source = await fs.lstat(moved.absolute).catch(() => undefined);
      if (source) continue;
    }
    const before = state.before.get(moved ? moved.relative : to.relative);
    if (files.length >= CHANGE_LIMITS.filesPerCall) {
      const changed = describe(to.relative, moved?.relative ?? null, before, after, { call: 0 }, { remainingRunBytes: 0 });
      if (changed) omittedFiles++;
      continue;
    }
    const change = describe(to.relative, moved?.relative ?? null, before, after, remaining, budget);
    if (change) files.push(change);
  }
  if (!files.length && !omittedFiles) return undefined;
  return { version: CHANGE_ARTIFACT_VERSION, tool: tool as ChangeArtifact["tool"], toolCallId, files, omittedFiles };
}

/** Drop patch text so an artifact fits a byte budget, keeping the file list. */
export function withoutPatches(artifact: ChangeArtifact, reason: ChangeOmission): ChangeArtifact {
  return { ...artifact, files: artifact.files.map((file) => file.patch === null ? file
    : { ...file, patch: null, truncated: false, omitted: reason }) };
}

/** Light structural check for artifacts read back from saved sessions. */
export function isChangeArtifact(value: unknown): value is ChangeArtifact {
  if (!value || typeof value !== "object") return false;
  const artifact = value as Partial<ChangeArtifact>;
  return artifact.version === CHANGE_ARTIFACT_VERSION && typeof artifact.tool === "string" && CHANGE_TOOLS.has(artifact.tool) &&
    typeof artifact.toolCallId === "string" && Array.isArray(artifact.files) &&
    artifact.files.every((file) => file && typeof file.path === "string" && !path.isAbsolute(file.path) &&
      !file.path.split("/").includes("..") && (file.patch === null || typeof file.patch === "string"));
}
