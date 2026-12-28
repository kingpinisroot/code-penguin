// Read-only helper-agent transcripts: a bounded, redacted copy of what a
// helper said and did, kept beside the parent conversation and deleted with
// it. Tool calls appear only as renderer displays (allowlisted inputs, bounded
// output); raw arguments such as file contents are never stored.
// Contract: src/desktop/ACTIVITY_CONTRACT.md (§3).
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChatMessage, ProviderToolCall } from "../llm/provider.js";
import { redactSecretsInString, redactStreamingReasoning, SUBAGENT_TRANSCRIPTS_DIR_NAME } from "../sessions/index.js";
import { historyToolDisplay, storedToolDisplay, toolErrorDisplay, type ToolDisplay, type ToolDisplayStatus } from "../core/tool-display.js";
import { readBoundedFile } from "../util/fsx.js";

export const SUBAGENT_TRANSCRIPT_VERSION = 1;

export const SUBAGENT_TRANSCRIPT_LIMITS = Object.freeze({
  /** Entries kept per helper; the task entry is always first. */
  entries: 100,
  /** Serialized JSON size of one transcript record. */
  bytes: 1024 * 1024,
  /** Characters of one task, user or assistant text. */
  text: 50_000,
  /** Characters of one assistant reasoning block. */
  reasoning: 24_000,
  /** Characters of each tool display output stream inside a transcript. */
  output: 4096,
  /** Saved helper transcripts per conversation; later helpers are not recorded. */
  perConversation: 500,
  task: 16_000,
  summary: 32_000,
  error: 2000,
  tools: 30,
});

export type SubagentTranscriptEntry =
  | { kind: "task"; text: string; truncated?: true }
  | { kind: "user"; text: string; truncated?: true }
  | { kind: "assistant"; text: string; truncated?: true; reasoning?: string; reasoningTruncated?: true }
  | { kind: "tool"; toolCallId: string; name: string; display: ToolDisplay };

export interface SubagentTranscript {
  /**
   * The helper's ID (= agent_started/agent_finished id): the parent's `task`
   * tool call ID, a `delegate_task` subagentId, or an external runtime's child ID.
   */
  id: string;
  name: string;
  status: Exclude<ToolDisplayStatus, "running">;
  task: string;
  taskTruncated: boolean;
  summary: string | null;
  summaryTruncated: boolean;
  error: string | null;
  turns: number | null;
  toolsUsed: string[];
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** True when entries were dropped or clipped to fit the limits. */
  truncated: boolean;
  entries: SubagentTranscriptEntry[];
  /** Runtime that ran the helper ("penguin", "codex", "opencode", "claude", ...). Absent in older files. */
  runtime?: string;
  runtimeLabel?: string;
  model?: string;
  provider?: string;
  /** True for cross-runtime `delegate_task` helpers. */
  delegated?: boolean;
}

interface StoredTranscript extends SubagentTranscript { version: typeof SUBAGENT_TRANSCRIPT_VERSION; sessionId: string }

export interface CollectedMessage { message: ChatMessage; reasoning?: string }

const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const STATUSES = new Set(["completed", "failed", "stopped"]);

/** Tool call IDs come from providers: any short single-line string. */
export function validSubagentId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id);
}

function clip(value: string, max: number, redact: (text: string) => string = redactSecretsInString) {
  const clean = redact(value);
  return clean.length > max ? { text: clean.slice(0, max), truncated: true as const } : { text: clean };
}

/** Bound a display for a transcript: output streams shortened, helper details dropped. */
function boundedDisplay(display: ToolDisplay): ToolDisplay {
  const out = { ...display };
  delete out.subagent;
  for (const key of ["stdout", "stderr", "output"] as const) {
    const stream = out[key];
    if (stream && stream.text.length > SUBAGENT_TRANSCRIPT_LIMITS.output) {
      out[key] = { ...stream, text: stream.text.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.output), truncated: true };
    }
  }
  return out;
}

/**
 * Build redacted, bounded entries from a helper's messages (as reported by
 * onMessage, so assistant reasoning is included). Tool calls are paired with
 * their results; calls without a result are shown as stopped.
 */
export function transcriptEntries(task: string, messages: readonly CollectedMessage[]): { entries: SubagentTranscriptEntry[]; truncated: boolean } {
  let truncated = false;
  const first = clip(task, SUBAGENT_TRANSCRIPT_LIMITS.text);
  const head: SubagentTranscriptEntry = { kind: "task", text: first.text, ...(first.truncated ? { truncated: true } : {}) };
  if (first.truncated) truncated = true;
  const body: SubagentTranscriptEntry[] = [];
  const pending = new Map<string, { call: ProviderToolCall; index: number }>();
  let skippedPrompt = false;
  for (const { message, reasoning } of messages) {
    if (message.role === "user") {
      // The first user message is the task itself.
      if (!skippedPrompt) { skippedPrompt = true; continue; }
      const text = clip(message.content ?? "", SUBAGENT_TRANSCRIPT_LIMITS.text);
      if (text.truncated) truncated = true;
      body.push({ kind: "user", text: text.text, ...(text.truncated ? { truncated: true } : {}) });
    } else if (message.role === "assistant") {
      const text = clip(message.content ?? "", SUBAGENT_TRANSCRIPT_LIMITS.text);
      const thought = reasoning ? clip(reasoning, SUBAGENT_TRANSCRIPT_LIMITS.reasoning, redactStreamingReasoning) : undefined;
      if (text.truncated || thought?.truncated) truncated = true;
      if (text.text || thought?.text) {
        body.push({ kind: "assistant", text: text.text, ...(text.truncated ? { truncated: true } : {}),
          ...(thought?.text ? { reasoning: thought.text, ...(thought.truncated ? { reasoningTruncated: true } : {}) } : {}) });
      }
      for (const call of message.toolCalls ?? []) {
        const index = body.length;
        // Placeholder until the result arrives; replaced in place below.
        body.push({ kind: "tool", toolCallId: String(call.id).slice(0, 256), name: String(call.name).slice(0, 160),
          display: boundedDisplay(toolErrorDisplay(call.name, call.args, "Run stopped")) });
        pending.set(call.id, { call, index });
      }
    } else if (message.role === "tool" && message.toolCallId) {
      const match = pending.get(message.toolCallId);
      if (!match) continue;
      pending.delete(message.toolCallId);
      const display = historyToolDisplay(match.call.name, match.call.args, message.content);
      if (display) body[match.index] = { kind: "tool", toolCallId: String(match.call.id).slice(0, 256),
        name: String(match.call.name).slice(0, 160), display: boundedDisplay(display) };
    }
  }
  let entries = [head, ...body];
  if (entries.length > SUBAGENT_TRANSCRIPT_LIMITS.entries) {
    // Keep the task and the most recent work.
    entries = [head, ...body.slice(body.length - (SUBAGENT_TRANSCRIPT_LIMITS.entries - 1))];
    truncated = true;
  }
  return { entries, truncated };
}

/** Fit a record into the byte limit by dropping the oldest entries after the task. */
function fitRecord<T extends { entries: SubagentTranscriptEntry[]; truncated: boolean }>(record: T): T {
  const size = () => Buffer.byteLength(JSON.stringify(record));
  while (size() > SUBAGENT_TRANSCRIPT_LIMITS.bytes && record.entries.length > 1) {
    record.entries.splice(1, Math.max(1, Math.ceil((record.entries.length - 1) / 10)));
    record.truncated = true;
  }
  return record;
}

function text(value: unknown, max: number): { text: string; truncated: boolean } | undefined {
  if (typeof value !== "string") return undefined;
  const clean = redactSecretsInString(value);
  return { text: clean.slice(0, max), truncated: clean.length > max };
}

function iso(value: unknown): string | null {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;
}

/** An optional single-line label (runtime, model, provider), redacted and bounded. */
function label(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = redactSecretsInString(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? clean.slice(0, max) : undefined;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Validate, redact and bound a transcript, as written and as read back. Returns undefined when invalid. */
export function sanitizeTranscript(value: unknown): SubagentTranscript | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!validSubagentId(raw.id) || typeof raw.name !== "string" || !STATUSES.has(raw.status as string)) return undefined;
  const limits = SUBAGENT_TRANSCRIPT_LIMITS;
  const task = text(raw.task, limits.task) ?? { text: "", truncated: false };
  const summary = text(raw.summary, limits.summary);
  const error = text(raw.error, limits.error);
  let truncated = raw.truncated === true;
  const entries: SubagentTranscriptEntry[] = [];
  for (const item of Array.isArray(raw.entries) ? raw.entries.slice(0, limits.entries) : []) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.kind === "task" || entry.kind === "user") {
      const body = text(entry.text, limits.text);
      if (!body) continue;
      entries.push({ kind: entry.kind, text: body.text, ...(body.truncated || entry.truncated === true ? { truncated: true } : {}) });
    } else if (entry.kind === "assistant") {
      const body = text(entry.text, limits.text) ?? { text: "", truncated: false };
      const thought = typeof entry.reasoning === "string" ? redactStreamingReasoning(entry.reasoning) : undefined;
      entries.push({ kind: "assistant", text: body.text, ...(body.truncated || entry.truncated === true ? { truncated: true } : {}),
        ...(thought ? { reasoning: thought.slice(0, limits.reasoning),
          ...(thought.length > limits.reasoning || entry.reasoningTruncated === true ? { reasoningTruncated: true } : {}) } : {}) });
    } else if (entry.kind === "tool") {
      const display = storedToolDisplay(entry.display, limits.output);
      const id = text(entry.toolCallId, 256);
      const name = text(entry.name, 160);
      if (!display || !id?.text || !name?.text) continue;
      entries.push({ kind: "tool", toolCallId: id.text, name: name.text, display });
    }
  }
  if (Array.isArray(raw.entries) && raw.entries.length > limits.entries) truncated = true;
  const runtime = label(raw.runtime, 40);
  const runtimeLabel = label(raw.runtimeLabel, 80);
  const model = label(raw.model, 200);
  const provider = label(raw.provider, 200);
  return fitRecord({
    id: raw.id, name: label(raw.name, 80) ?? "", status: raw.status as SubagentTranscript["status"],
    task: task.text, taskTruncated: task.truncated || raw.taskTruncated === true,
    summary: summary?.text ?? null, summaryTruncated: Boolean(summary?.truncated) || raw.summaryTruncated === true,
    error: error?.text ?? null, turns: count(raw.turns),
    toolsUsed: (Array.isArray(raw.toolsUsed) ? raw.toolsUsed : []).filter((item): item is string => typeof item === "string")
      .slice(0, limits.tools).map((item) => redactSecretsInString(item).slice(0, 80)),
    durationMs: count(raw.durationMs), startedAt: iso(raw.startedAt), finishedAt: iso(raw.finishedAt),
    truncated, entries,
    ...(runtime ? { runtime } : {}), ...(runtimeLabel ? { runtimeLabel } : {}),
    ...(model ? { model } : {}), ...(provider ? { provider } : {}),
    ...(raw.delegated === true ? { delegated: true } : {}),
  });
}

/** Stored file name for a helper: a digest, so any provider ID maps to a safe name. */
export function transcriptFileName(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 40) + ".json";
}

/** The latest save of each conversation folder. */
const saves = new Map<string, Promise<unknown>>();

/**
 * Run the saves of one conversation one after another, whichever store they come from: counting the files and adding one must not
 * overlap, or helpers that end together exceed the limit. Other processes need no care, because one run holds the conversation.
 */
async function inTurn<T>(directory: string, save: () => Promise<T>): Promise<T> {
  const turn = Promise.resolve(saves.get(directory)).then(save, save);
  saves.set(directory, turn);
  try { return await turn; }
  finally { if (saves.get(directory) === turn) saves.delete(directory); }
}

/**
 * One folder per conversation under `$PENGUIN_HOME/subagent-transcripts/`,
 * one file per helper. Folders are 0700, files 0600 and written atomically;
 * symlinks are refused. `deleteSession` removes the folder.
 */
export class SubagentTranscriptStore {
  private readonly root: string;
  constructor(home: string) { this.root = path.join(home, SUBAGENT_TRANSCRIPTS_DIR_NAME); }

  private directory(sessionId: string) {
    if (!SESSION_ID.test(sessionId)) throw new Error("Invalid conversation ID.");
    return path.join(this.root, sessionId);
  }

  /** Save a helper's transcript. Returns false when it was not saved (invalid, limit reached, storage failure). */
  async save(sessionId: string, transcript: SubagentTranscript): Promise<boolean> {
    try {
      const record = sanitizeTranscript(transcript);
      if (!record) return false;
      const directory = this.directory(sessionId);
      return await inTurn(directory, () => this.write(directory, sessionId, record));
    } catch {
      return false;
    }
  }

  private async write(directory: string, sessionId: string, record: SubagentTranscript): Promise<boolean> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootInfo = await lstat(this.root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return false;
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const file = path.join(directory, transcriptFileName(record.id));
    const existing = await lstat(file).catch(() => undefined);
    if (existing && !existing.isFile()) return false;
    if (!existing && (await readdir(directory)).filter((name) => name.endsWith(".json")).length >= SUBAGENT_TRANSCRIPT_LIMITS.perConversation) {
      return false;
    }
    const stored: StoredTranscript = { version: SUBAGENT_TRANSCRIPT_VERSION, sessionId, ...record };
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
    try { await rename(temp, file); }
    finally { await rm(temp, { force: true }); }
    return true;
  }

  /** The saved transcript, revalidated and redacted; undefined when absent or invalid. */
  async read(sessionId: string, id: string): Promise<SubagentTranscript | undefined> {
    if (!validSubagentId(id)) return undefined;
    const file = path.join(this.directory(sessionId), transcriptFileName(id));
    try {
      const info = await lstat(path.dirname(file));
      if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
      const { data } = await readBoundedFile(file, { maxBytes: SUBAGENT_TRANSCRIPT_LIMITS.bytes * 2 });
      const parsed = JSON.parse(data.toString("utf8")) as Partial<StoredTranscript>;
      if (parsed?.version !== SUBAGENT_TRANSCRIPT_VERSION || parsed.sessionId !== sessionId || parsed.id !== id) return undefined;
      return sanitizeTranscript(parsed);
    } catch {
      return undefined;
    }
  }

  /** Synchronous presence check for session payloads: helper IDs → has a saved file. */
  presence(sessionId: string): (id: string) => boolean {
    let names: Set<string>;
    try {
      const directory = this.directory(sessionId);
      const info = lstatSync(directory);
      names = info.isDirectory() && !info.isSymbolicLink() ? new Set(readdirSync(directory)) : new Set();
    } catch { names = new Set(); }
    return (id) => validSubagentId(id) && names.has(transcriptFileName(id));
  }
}
