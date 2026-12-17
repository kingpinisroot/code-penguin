// Conversation artifacts: standalone documents created by the agent
// (artifactWrite), by the user (API, or from an assistant message), or kept
// automatically from a run's output (artifact-capture.ts). Stored beside the transcript, never in it. Contract: src/desktop/ARTIFACTS_CONTRACT.md.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ARTIFACTS_DIR_NAME, redactSecretsInString } from "../sessions/index.js";
import { withFileLock } from "../util/fileLock.js";
import { RequestError } from "./request.js";

export const ARTIFACTS_API_VERSION = 1;

export const ARTIFACT_LIMITS = Object.freeze({
  titleChars: 120,
  /** UTF-8 bytes of one artifact's content. */
  contentBytes: 256 * 1024,
  /** Artifacts per conversation. */
  perConversation: 50,
  /** UTF-8 bytes of all artifact content in one conversation. */
  conversationBytes: 4 * 1024 * 1024,
  languageChars: 40,
  /** Artifacts one run may create (updates are not counted). */
  createsPerRun: 20,
  /** Automatic artifacts stop here, so room is left for explicit ones. */
  automaticPerConversation: 30,
  /** Removed automatic artifacts remembered per conversation. */
  dismissed: 200,
});

/** Formats accepted now. Both are rendered as text; neither may execute. */
export const ARTIFACT_FORMATS = ["markdown", "code"] as const;
/** Reserved for later contract versions; rejected with `format_unavailable`. */
export const RESERVED_ARTIFACT_FORMATS = ["html", "svg", "image"] as const;
export type ArtifactFormat = typeof ARTIFACT_FORMATS[number];

export type ArtifactOrigin =
  | { kind: "agent"; runId: string; toolCallId: string }
  | { kind: "message"; messageId: string }
  | { kind: "user" }
  /** Kept automatically when a run ended: from its answer, or a document file it created. */
  | { kind: "auto"; runId: string; source: "response" | "file"; path?: string };

export interface ArtifactMeta {
  id: string;
  sessionId: string;
  title: string;
  format: ArtifactFormat;
  /** Code artifacts only: a language hint for highlighting, never executed. */
  language?: string;
  bytes: number;
  /** Starts at 1 and grows with every change. */
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Who created it. */
  origin: ArtifactOrigin;
  /** Who made the latest change. */
  updatedBy: "agent" | "user";
}

export interface Artifact extends ArtifactMeta { content: string }

interface ArtifactIndex {
  version: 1; sessionId: string; artifacts: ArtifactMeta[];
  /** IDs of automatic artifacts the user removed: they are not created again. */
  dismissed?: string[];
}

export interface ArtifactInput {
  title?: unknown;
  format?: unknown;
  language?: unknown;
  content?: unknown;
}

const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const ARTIFACT_ID = /^art_[a-f0-9]{24}$/;

function fail(status: number, code: string, message: string, details?: Record<string, unknown>): never {
  throw new RequestError(status, message, code, details);
}

export function artifactTitle(value: unknown): string {
  if (typeof value !== "string") fail(400, "invalid_title", "Give the artifact a title.");
  const title = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!title) fail(400, "invalid_title", "Give the artifact a title.");
  if (title.length > ARTIFACT_LIMITS.titleChars) {
    fail(400, "title_too_long", `Artifact titles are limited to ${ARTIFACT_LIMITS.titleChars} characters.`, { limit: ARTIFACT_LIMITS.titleChars });
  }
  return title;
}

export function artifactFormat(value: unknown): ArtifactFormat {
  if (value === undefined) return "markdown";
  if (typeof value === "string" && (ARTIFACT_FORMATS as readonly string[]).includes(value)) return value as ArtifactFormat;
  if (typeof value === "string" && (RESERVED_ARTIFACT_FORMATS as readonly string[]).includes(value)) {
    fail(400, "format_unavailable", `The ${value} artifact format is not available yet. Use markdown or code.`, { formats: [...ARTIFACT_FORMATS] });
  }
  fail(400, "invalid_format", "Choose an artifact format: markdown or code.", { formats: [...ARTIFACT_FORMATS] });
}

function artifactLanguage(value: unknown, format: ArtifactFormat): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (format !== "code" || typeof value !== "string" || !/^[a-z0-9][a-z0-9+#._-]*$/i.test(value) ||
      value.length > ARTIFACT_LIMITS.languageChars) {
    fail(400, "invalid_language", "A language hint is a short name such as typescript, and only code artifacts take one.");
  }
  return value.toLowerCase();
}

/** Validate content and remove recognizable secrets, as transcripts do. */
export function artifactContent(value: unknown): string {
  if (typeof value !== "string") fail(400, "invalid_content", "Artifact content must be text.");
  if (value.includes("\u0000")) fail(400, "invalid_content", "Artifact content must be text.");
  if (Buffer.byteLength(value, "utf8") > ARTIFACT_LIMITS.contentBytes) {
    fail(413, "content_too_large", `Artifact content is limited to ${ARTIFACT_LIMITS.contentBytes / 1024} KiB.`, { limit: ARTIFACT_LIMITS.contentBytes });
  }
  return redactSecretsInString(value);
}

export function validArtifactId(id: string) {
  return ARTIFACT_ID.test(id);
}

export class ArtifactStore {
  private readonly root: string;
  constructor(home: string) { this.root = path.join(home, ARTIFACTS_DIR_NAME); }

  private directory(sessionId: string) {
    if (!SESSION_ID.test(sessionId)) fail(400, "invalid_parameter", "Invalid conversation ID.", { parameter: "sessionId" });
    return path.join(this.root, sessionId);
  }

  private async readIndex(sessionId: string): Promise<ArtifactIndex> {
    const file = path.join(this.directory(sessionId), "index.json");
    try {
      const info = await lstat(file);
      if (!info.isFile()) throw new Error("Artifact index is not a regular file.");
      const parsed = JSON.parse(await readFile(file, "utf8")) as ArtifactIndex;
      if (parsed?.version !== 1 || parsed.sessionId !== sessionId || !Array.isArray(parsed.artifacts)) throw new Error("Invalid artifact index.");
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, sessionId, artifacts: [] };
      throw error;
    }
  }

  private async write(file: string, data: string) {
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, data, { mode: 0o600, flag: "wx" });
    try { await rename(temp, file); }
    finally { await rm(temp, { force: true }); }
  }

  private async locked<T>(sessionId: string, action: (index: ArtifactIndex, directory: string) => Promise<T>): Promise<T> {
    const directory = this.directory(sessionId);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Artifact folder must be a regular directory.");
    return withFileLock(path.join(directory, "index.lock"), async () => action(await this.readIndex(sessionId), directory));
  }

  async list(sessionId: string): Promise<ArtifactMeta[]> {
    return (await this.readIndex(sessionId)).artifacts;
  }

  async read(sessionId: string, id: string): Promise<Artifact> {
    const meta = (await this.readIndex(sessionId)).artifacts.find((item) => item.id === id);
    if (!meta || !validArtifactId(id)) fail(404, "artifact_not_found", "This artifact no longer exists.");
    const content = await readFile(path.join(this.directory(sessionId), `${id}.txt`), "utf8");
    return { ...meta, content };
  }

  async create(sessionId: string, input: ArtifactInput, origin: ArtifactOrigin): Promise<Artifact> {
    const title = artifactTitle(input.title);
    const format = artifactFormat(input.format);
    const language = artifactLanguage(input.language, format);
    const content = artifactContent(input.content);
    return this.locked(sessionId, async (index, directory) => {
      if (index.artifacts.length >= ARTIFACT_LIMITS.perConversation) {
        fail(409, "artifact_limit", `A conversation can hold ${ARTIFACT_LIMITS.perConversation} artifacts. Remove one first.`,
          { limit: ARTIFACT_LIMITS.perConversation });
      }
      const bytes = Buffer.byteLength(content, "utf8");
      this.assertStorage(index, bytes);
      const now = new Date().toISOString();
      const meta: ArtifactMeta = { id: `art_${randomBytes(12).toString("hex")}`, sessionId, title, format,
        ...(language ? { language } : {}), bytes, revision: 1, createdAt: now, updatedAt: now, origin,
        updatedBy: origin.kind === "agent" ? "agent" : "user" };
      return this.insert(index, directory, meta, content);
    });
  }

  private async insert(index: ArtifactIndex, directory: string, meta: ArtifactMeta, content: string): Promise<Artifact> {
    // Content first: an index entry never points at missing content.
    await this.write(path.join(directory, `${meta.id}.txt`), content);
    index.artifacts.push(meta);
    try { await this.write(path.join(directory, "index.json"), JSON.stringify(index)); }
    catch (error) { await rm(path.join(directory, `${meta.id}.txt`), { force: true }); throw error; }
    return { ...meta, content };
  }

  /** The artifact that already holds this content; surrounding blank space is ignored. */
  private async holding(index: ArtifactIndex, directory: string, format: ArtifactFormat, content: string, title?: string) {
    const wanted = content.trim();
    const bytes = Buffer.byteLength(wanted, "utf8");
    for (const item of index.artifacts) {
      if (item.format !== format || item.bytes < bytes || item.bytes > bytes + 64 || (title !== undefined && item.title !== title)) continue;
      const stored = await readFile(path.join(directory, `${item.id}.txt`), "utf8").catch(() => undefined);
      if (stored?.trim() === wanted) return { ...item, content: stored };
    }
    return undefined;
  }

  /** An existing artifact with the same title, format and content, so a repeated call does not add a copy. */
  async identical(sessionId: string, input: ArtifactInput): Promise<Artifact | undefined> {
    const title = artifactTitle(input.title);
    const format = artifactFormat(input.format);
    const content = artifactContent(input.content);
    return this.holding(await this.readIndex(sessionId), this.directory(sessionId), format, content, title);
  }

  /**
   * Keep a document a run produced. The ID is derived from the conversation and
   * `key`, so the same document is never stored twice and a new version updates
   * it. Returns undefined when there is nothing to do: the content is already
   * stored, the user edited or removed this artifact, or the limits are reached.
   */
  async capture(sessionId: string, key: string, input: ArtifactInput, origin: Extract<ArtifactOrigin, { kind: "auto" }>,
    createNew = true): Promise<{ action: "created" | "updated"; artifact: Artifact } | undefined> {
    const title = artifactTitle(input.title);
    const format = artifactFormat(input.format);
    const language = artifactLanguage(input.language, format);
    const content = artifactContent(input.content);
    const id = `art_${createHash("sha256").update(JSON.stringify([sessionId, key])).digest("hex").slice(0, 24)}`;
    return this.locked(sessionId, async (index, directory) => {
      if (index.dismissed?.includes(id)) return undefined;
      const existing = index.artifacts.find((item) => item.id === id);
      if (existing ? existing.updatedBy === "user" : !createNew || index.artifacts.length >= ARTIFACT_LIMITS.automaticPerConversation) return undefined;
      if (await this.holding(index, directory, format, content)) return undefined;
      const bytes = Buffer.byteLength(content, "utf8");
      this.assertStorage(index, bytes - (existing?.bytes ?? 0));
      const now = new Date().toISOString();
      if (!existing) {
        return { action: "created", artifact: await this.insert(index, directory, { id, sessionId, title, format,
          ...(language ? { language } : {}), bytes, revision: 1, createdAt: now, updatedAt: now, origin, updatedBy: "agent" }, content) };
      }
      await this.write(path.join(directory, `${id}.txt`), content);
      Object.assign(existing, { bytes, revision: existing.revision + 1, updatedAt: now, origin });
      await this.write(path.join(directory, "index.json"), JSON.stringify(index));
      return { action: "updated", artifact: { ...existing, content } };
    });
  }

  /**
   * Replace an artifact's title and/or content. `baseRevision`, when given,
   * must match the stored revision (409 revision_conflict otherwise).
   */
  async update(sessionId: string, id: string, input: ArtifactInput & { baseRevision?: unknown }, by: "agent" | "user"): Promise<Artifact> {
    if (input.title === undefined && input.content === undefined && input.language === undefined) {
      fail(400, "invalid_parameter", "Change the title, content or language.");
    }
    if (input.format !== undefined) fail(400, "invalid_parameter", "An artifact keeps its format.", { parameter: "format" });
    if (input.baseRevision !== undefined && (!Number.isSafeInteger(input.baseRevision) || Number(input.baseRevision) < 1)) {
      fail(400, "invalid_parameter", "baseRevision must be a positive integer.", { parameter: "baseRevision" });
    }
    const title = input.title === undefined ? undefined : artifactTitle(input.title);
    const content = input.content === undefined ? undefined : artifactContent(input.content);
    return this.locked(sessionId, async (index, directory) => {
      const meta = validArtifactId(id) ? index.artifacts.find((item) => item.id === id) : undefined;
      if (!meta) fail(404, "artifact_not_found", "This artifact no longer exists.");
      if (input.baseRevision !== undefined && input.baseRevision !== meta.revision) {
        fail(409, "revision_conflict", "This artifact changed since you opened it. Reload it to see the latest version.", { revision: meta.revision });
      }
      const language = input.language === undefined ? meta.language : artifactLanguage(input.language, meta.format);
      if (content !== undefined) {
        const bytes = Buffer.byteLength(content, "utf8");
        this.assertStorage(index, bytes - meta.bytes);
        await this.write(path.join(directory, `${id}.txt`), content);
        meta.bytes = bytes;
      }
      if (title !== undefined) meta.title = title;
      if (language) meta.language = language;
      else delete meta.language;
      meta.revision += 1;
      meta.updatedAt = new Date().toISOString();
      meta.updatedBy = by;
      await this.write(path.join(directory, "index.json"), JSON.stringify(index));
      return { ...meta, content: content ?? await readFile(path.join(directory, `${id}.txt`), "utf8") };
    });
  }

  async remove(sessionId: string, id: string): Promise<void> {
    await this.locked(sessionId, async (index, directory) => {
      const position = validArtifactId(id) ? index.artifacts.findIndex((item) => item.id === id) : -1;
      if (position < 0) fail(404, "artifact_not_found", "This artifact no longer exists.");
      const [removed] = index.artifacts.splice(position, 1);
      if (removed.origin.kind === "auto") index.dismissed = [...(index.dismissed ?? []), id].slice(-ARTIFACT_LIMITS.dismissed);
      await this.write(path.join(directory, "index.json"), JSON.stringify(index));
      await rm(path.join(directory, `${id}.txt`), { force: true });
    });
  }

  private assertStorage(index: ArtifactIndex, added: number) {
    const total = index.artifacts.reduce((sum, item) => sum + item.bytes, 0) + added;
    if (added > 0 && total > ARTIFACT_LIMITS.conversationBytes) {
      fail(413, "storage_limit", `A conversation's artifacts are limited to ${ARTIFACT_LIMITS.conversationBytes / 1024 / 1024} MiB in total.`,
        { limit: ARTIFACT_LIMITS.conversationBytes });
    }
  }
}

/** Default title for an artifact made from a message: its first heading or line. */
export function titleFromContent(content: string): string {
  const line = content.split(/\r?\n/).map((item) => item.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  const title = line.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return (title.length > ARTIFACT_LIMITS.titleChars ? title.slice(0, ARTIFACT_LIMITS.titleChars - 1).trimEnd() + "…" : title) || "Untitled";
}
