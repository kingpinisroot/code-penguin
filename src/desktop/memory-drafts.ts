// Project Memory Drafts: memory notes the agent proposes and the user reviews.
// Proposing never touches project memory; only the user's Accept writes a new
// note, and never over an existing one. Contract: src/desktop/MEMORY_DRAFTS_CONTRACT.md.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactSecretsInString } from "../sessions/index.js";
import { withFileLock } from "../util/fileLock.js";
import { RequestError } from "./request.js";

export const MEMORY_DRAFTS_API_VERSION = 1;
export const MEMORY_DRAFTS_DIR_NAME = "memory-drafts";

export const MEMORY_DRAFT_LIMITS = Object.freeze({
  titleChars: 120,
  /** UTF-8 bytes of a draft's Markdown. */
  contentBytes: 16 * 1024,
  reasonChars: 500,
  /** Pending drafts per project. */
  pending: 20,
  /** Drafts kept per project in any state; the oldest decided ones go first. */
  records: 100,
  /** Drafts one run may propose. */
  perRun: 5,
  /** Dismissed suggestions remembered per project, so they are not proposed again. */
  dismissedRemembered: 200,
  dismissedDays: 90,
  /** Pending drafts older than this are dropped on the next change. */
  pendingDays: 30,
});

export type MemoryDraftStatus = "pending" | "accepted" | "dismissed";

export interface MemoryDraft {
  id: string;
  projectId: string;
  /** The project's workspace when the draft was proposed (null for projects without one). */
  workspace: string | null;
  title: string;
  content: string;
  reason: string;
  status: MemoryDraftStatus;
  createdAt: string;
  updatedAt: string;
  origin: { sessionId?: string; runId?: string };
  /** Accepted drafts: the memory note that was created. */
  acceptedAs?: { name: string; path: string };
}

interface DraftRecord {
  version: 1;
  projectId: string;
  drafts: MemoryDraft[];
  dismissed: Array<{ fingerprint: string; at: string }>;
}

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DRAFT_ID = /^md_[a-f0-9]{24}$/;
const DAY = 86_400_000;

function fail(status: number, code: string, message: string, details?: Record<string, unknown>): never {
  throw new RequestError(status, message, code, details);
}

function oneLine(value: unknown, field: string, limit: number, required = true) {
  if (typeof value !== "string" && (required || value !== undefined)) fail(400, "invalid_parameter", `${field} must be text.`, { parameter: field });
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (required && !text) fail(400, "invalid_parameter", `Enter a ${field}.`, { parameter: field });
  if (text.length > limit) fail(400, `${field}_too_long`, `The ${field} is limited to ${limit} characters.`, { parameter: field, limit });
  return redactSecretsInString(text);
}

export function draftContent(value: unknown, limit: number = MEMORY_DRAFT_LIMITS.contentBytes) {
  if (typeof value !== "string" || !value.trim() || value.includes("\u0000")) {
    fail(400, "invalid_parameter", "Enter the note's Markdown content.", { parameter: "content" });
  }
  if (Buffer.byteLength(value, "utf8") > limit) {
    fail(413, "content_too_large", `Memory drafts are limited to ${limit / 1024} KiB.`, { limit });
  }
  return redactSecretsInString(value.trim()) + "\n";
}

/** Same suggestion, whatever the whitespace or letter case. */
export function draftFingerprint(title: string, content: string) {
  const normal = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${normal(title)}\n${normal(content)}`).digest("hex");
}

/** Memory note filename for a title: lowercase words joined by hyphens. */
export function noteName(title: string) {
  const base = title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 59).replace(/-+$/g, "");
  return `${base || "note"}.md`;
}

export interface ProposeInput { title?: unknown; content?: unknown; reason?: unknown }

export class MemoryDraftStore {
  private readonly root: string;
  constructor(home: string) { this.root = path.join(home, MEMORY_DRAFTS_DIR_NAME); }

  private file(projectId: string) {
    if (!PROJECT_ID.test(projectId)) fail(400, "invalid_parameter", "Invalid project ID.", { parameter: "projectId" });
    return path.join(this.root, `${projectId}.json`);
  }

  private async read(projectId: string): Promise<DraftRecord> {
    try {
      const parsed = JSON.parse(await readFile(this.file(projectId), "utf8")) as DraftRecord;
      if (parsed?.version !== 1 || parsed.projectId !== projectId || !Array.isArray(parsed.drafts) || !Array.isArray(parsed.dismissed)) {
        throw new Error("Invalid memory draft record.");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, projectId, drafts: [], dismissed: [] };
      throw error;
    }
  }

  private async locked<T>(projectId: string, action: (record: DraftRecord) => Promise<T>): Promise<T> {
    const file = this.file(projectId);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Memory draft folder must be a regular directory.");
    return withFileLock(file + ".lock", async () => {
      const record = await this.read(projectId);
      const result = await action(record);
      this.prune(record);
      const temp = `${file}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      try { await rename(temp, file); }
      finally { await rm(temp, { force: true }); }
      return result;
    });
  }

  private prune(record: DraftRecord) {
    const now = Date.now();
    record.drafts = record.drafts.filter((draft) => draft.status !== "pending" || now - Date.parse(draft.createdAt) < MEMORY_DRAFT_LIMITS.pendingDays * DAY);
    while (record.drafts.length > MEMORY_DRAFT_LIMITS.records) {
      const index = record.drafts.findIndex((draft) => draft.status !== "pending");
      record.drafts.splice(index < 0 ? 0 : index, 1);
    }
    record.dismissed = record.dismissed
      .filter((item) => now - Date.parse(item.at) < MEMORY_DRAFT_LIMITS.dismissedDays * DAY)
      .slice(-MEMORY_DRAFT_LIMITS.dismissedRemembered);
  }

  async list(projectId: string, status?: MemoryDraftStatus): Promise<MemoryDraft[]> {
    const record = await this.read(projectId);
    return record.drafts.filter((draft) => !status || draft.status === status);
  }

  async get(projectId: string, id: string): Promise<MemoryDraft> {
    const draft = DRAFT_ID.test(id) ? (await this.read(projectId)).drafts.find((item) => item.id === id) : undefined;
    if (!draft) fail(404, "draft_not_found", "This memory draft no longer exists.");
    return draft;
  }

  /**
   * Record a proposal. Returns the existing pending draft for a repeated
   * suggestion (`duplicate: true`). Never touches project memory.
   */
  async propose(projectId: string, workspace: string | null, input: ProposeInput, origin: MemoryDraft["origin"]) {
    const title = oneLine(input.title, "title", MEMORY_DRAFT_LIMITS.titleChars);
    const content = draftContent(input.content);
    const reason = oneLine(input.reason, "reason", MEMORY_DRAFT_LIMITS.reasonChars);
    const fingerprint = draftFingerprint(title, content);
    return this.locked(projectId, async (record) => {
      const same = (draft: MemoryDraft) => draftFingerprint(draft.title, draft.content) === fingerprint && draft.workspace === workspace;
      const pending = record.drafts.find((draft) => draft.status === "pending" && same(draft));
      if (pending) return { draft: pending, duplicate: true };
      if (record.dismissed.some((item) => item.fingerprint === fingerprint)) {
        fail(409, "recently_dismissed", "The user dismissed this suggestion. Do not propose it again.");
      }
      if (record.drafts.some((draft) => draft.status === "accepted" && same(draft))) {
        fail(409, "already_accepted", "This note was already accepted into project memory.");
      }
      if (record.drafts.filter((draft) => draft.status === "pending").length >= MEMORY_DRAFT_LIMITS.pending) {
        fail(409, "draft_limit", `This project already has ${MEMORY_DRAFT_LIMITS.pending} memory drafts waiting for review.`,
          { limit: MEMORY_DRAFT_LIMITS.pending });
      }
      const now = new Date().toISOString();
      const draft: MemoryDraft = { id: `md_${randomBytes(12).toString("hex")}`, projectId, workspace, title, content, reason,
        status: "pending", createdAt: now, updatedAt: now, origin };
      record.drafts.push(draft);
      return { draft, duplicate: false };
    });
  }

  /**
   * Accept a pending draft. `write` creates the note (it must refuse to
   * replace an existing file) and runs while the record is locked, so a
   * draft is accepted at most once.
   */
  async accept(projectId: string, id: string, workspace: string | null,
    write: (draft: MemoryDraft) => Promise<{ name: string; path: string }>) {
    return this.locked(projectId, async (record) => {
      const draft = DRAFT_ID.test(id) ? record.drafts.find((item) => item.id === id) : undefined;
      if (!draft) fail(404, "draft_not_found", "This memory draft no longer exists.");
      if (draft.status === "accepted") fail(409, "already_accepted", "This draft was already accepted.", { acceptedAs: draft.acceptedAs });
      if (draft.status === "dismissed") fail(409, "draft_dismissed", "This draft was dismissed.");
      if (draft.workspace !== workspace) {
        fail(409, "workspace_changed", "The project's folder changed after this draft was proposed. Dismiss it, or ask again.");
      }
      draft.acceptedAs = await write(draft);
      draft.status = "accepted";
      draft.updatedAt = new Date().toISOString();
      return draft;
    });
  }

  /** Dismiss a pending draft and remember it so it is not proposed again. Idempotent. */
  async dismiss(projectId: string, id: string) {
    return this.locked(projectId, async (record) => {
      const draft = DRAFT_ID.test(id) ? record.drafts.find((item) => item.id === id) : undefined;
      if (!draft) fail(404, "draft_not_found", "This memory draft no longer exists.");
      if (draft.status === "accepted") fail(409, "already_accepted", "This draft was already accepted.", { acceptedAs: draft.acceptedAs });
      if (draft.status === "pending") {
        draft.status = "dismissed";
        draft.updatedAt = new Date().toISOString();
        record.dismissed.push({ fingerprint: draftFingerprint(draft.title, draft.content), at: draft.updatedAt });
      }
      return draft;
    });
  }

  /** Forget a deleted project's drafts. */
  async removeProject(projectId: string) {
    const file = this.file(projectId);
    await withFileLock(file + ".lock", () => rm(file, { force: true })).catch(() => rm(file, { force: true }));
  }
}
