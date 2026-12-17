// Automatic artifacts: keeps the substantial documents and code a chat run
// produced, so the Artifacts tab lists them without anyone saving them.
// Sources are the agent's committed answers and the document files it created
// in the workspace. Contract: src/desktop/ARTIFACTS_CONTRACT.md.
import { lstatSync } from "node:fs";
import path from "node:path";
import { isChangeArtifact } from "../core/changes.js";
import { resolveAllowedToolPath, readCapped, type PathDenyPredicate } from "../tools/fsutil.js";
import type { AgentRuntime, RuntimeEvent } from "../runtime/agent.js";
import { ARTIFACT_LIMITS, titleFromContent, type Artifact, type ArtifactFormat, type ArtifactStore } from "./artifacts.js";

export const CAPTURE_LIMITS = Object.freeze({
  /** Artifacts one run may take from its answers. */
  blocksPerRun: 5,
  /** Document files one run may add or refresh. */
  filesPerRun: 10,
  /** Answer text one run scans. */
  scanChars: 1024 * 1024,
  codeLines: 20,
  namedCodeLines: 8,
  documentChars: 400,
  /** An answer that is itself a document: it opens with a level-1 heading and is at least this long. */
  wholeAnswerChars: 1500,
});

export interface CapturedDocument {
  /** Identity within the conversation; the same key refreshes the same artifact. */
  key: string;
  title: string;
  format: ArtifactFormat;
  language?: string;
  content: string;
  source: "response" | "file";
  /** Workspace-relative path, for files. */
  path?: string;
}

const DOCUMENT_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
const MARKDOWN = new Set(["md", "markdown", "mdx"]);
/** Output and change listings are part of an answer, not documents. */
const TRANSIENT = new Set(["", "diff", "patch", "console", "shell-session", "output", "log", "text", "txt", "plaintext", "ansi"]);
const FILE_NAME = /^[\w@.-]+(?:\/[\w@.-]+)*\.[a-z0-9]{1,8}$/i;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "build", "vendor", "coverage", "target"]);

const fileName = (value: string | undefined) => value && value.length <= 200 && FILE_NAME.test(value) &&
  !value.split("/").includes("..") ? value.replace(/^\.\//, "") : undefined;
const clip = (value: string) => value.length > ARTIFACT_LIMITS.titleChars
  ? value.slice(0, ARTIFACT_LIMITS.titleChars - 1).trimEnd() + "…" : value;
const plain = (line: string) => line.replace(/^#+\s*/, "").replace(/[*_`]+/g, "").replace(/:\s*$/, "").trim();

/**
 * The documents and code listings in one answer, in order. Only closed fences
 * count, so an interrupted answer never yields half a file.
 */
export function documentsInAnswer(text: string): CapturedDocument[] {
  const answer = text.trim();
  if (/^# \S/.test(answer) && answer.length >= CAPTURE_LIMITS.wholeAnswerChars) {
    return [{ key: `content:${answer}`, title: titleFromContent(answer), format: "markdown", content: answer, source: "response" }];
  }
  const found: CapturedDocument[] = [];
  const lines = text.split(/\r?\n/);
  let heading: string | undefined;
  let previous = "";
  for (let index = 0; index < lines.length; index++) {
    const open = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[ \t]*(.*)$/.exec(lines[index]);
    if (!open) {
      const title = /^#{1,6}\s+(.+)$/.exec(lines[index]);
      if (title) heading = plain(title[1]);
      if (lines[index].trim()) previous = lines[index].trim();
      continue;
    }
    const [, fence, info, rest] = open;
    const [tag, tagged] = info.split(":", 2);
    const language = tag.toLowerCase();
    const markdown = MARKDOWN.has(language);
    let depth = 0;
    let end = index + 1;
    for (; end < lines.length; end++) {
      const line = /^ {0,3}(`{3,}|~{3,})[ \t]*(\S*)/.exec(lines[end]);
      if (!line || line[1][0] !== fence[0] || line[1].length < fence.length) continue;
      // Markdown documents often contain fences of their own with the same length.
      if (line[2]) { if (markdown) depth++; }
      else if (depth) depth--;
      else break;
    }
    if (end >= lines.length) break;
    const body = lines.slice(index + 1, end);
    const content = body.join("\n");
    const name = fileName(tagged) ?? fileName(/(?:title|filename|file|path)=["']?([^"'\s}]+)/.exec(rest)?.[1]) ??
      fileName(previous.replace(/^#+\s*/, "").replace(/[*`:]/g, "").trim());
    const label = plain(previous);
    previous = "";
    index = end;
    const size = body.filter((line) => line.trim()).length;
    if (markdown) {
      if (size < 8 && content.trim().length < CAPTURE_LIMITS.documentChars) continue;
      found.push({ key: name ? `name:${name}` : `content:${content.trim()}`, title: clip(name ?? titleFromContent(content)),
        format: "markdown", content, source: "response" });
      continue;
    }
    if (TRANSIENT.has(language) && !(name && language !== "diff" && language !== "patch")) continue;
    if (size < (name ? CAPTURE_LIMITS.namedCodeLines : CAPTURE_LIMITS.codeLines)) continue;
    const title = name ?? heading ?? (label && label.length <= 80 ? label : undefined) ?? `${language} code`;
    found.push({ key: name ? `name:${name}` : `content:${content.trim()}`, title: clip(title), format: "code",
      ...(/^[a-z0-9][a-z0-9+#._-]*$/.test(language) && language.length <= ARTIFACT_LIMITS.languageChars ? { language } : {}),
      content, source: "response" });
  }
  return found;
}

interface CaptureOptions {
  runId: string;
  store: ArtifactStore;
  workspace: string;
  isDenied: PathDenyPredicate;
  /** The run's conversation, once known. */
  sessionId(): string | undefined;
  /** Removes the run's secrets. */
  scrub(text: string): string;
  onArtifact(action: "created" | "updated", artifact: Artifact): void;
}

/**
 * Collects what one chat run produced and saves it when the runtime returns,
 * however the run ended. Failures here never affect the run.
 */
export class ArtifactCapture {
  private readonly started = Date.now();
  private readonly answers: string[] = [];
  private scanned = 0;
  /** The vendor answer so far: external runtimes only stream text. */
  private streamed = "";
  /** Touched document files; `created` when the run brought them into existence. */
  private readonly files = new Map<string, { created: boolean }>();

  constructor(private readonly options: CaptureOptions) {}

  observe(runtime: AgentRuntime): AgentRuntime {
    return { ...runtime, run: async (turn) => {
      try {
        return await runtime.run({ ...turn, onEvent: (event) => {
          try { this.onEvent(event, runtime.session === "vendor"); } catch { /* capturing never breaks a run */ }
          turn.onEvent(event);
        } });
      } finally { await this.finish().catch(() => undefined); }
    } };
  }

  private answer(text: string) {
    if (!text || this.scanned + text.length > CAPTURE_LIMITS.scanChars) return;
    this.scanned += text.length;
    this.answers.push(text);
  }

  private touched(file: string, created: boolean) {
    const relative = path.relative(this.options.workspace, path.resolve(this.options.workspace, file)).split(path.sep).join("/");
    const parts = relative.split("/");
    if (!relative || parts[0] === ".." || path.isAbsolute(relative) || !DOCUMENT_FILE.test(relative) ||
        parts.some((part) => part.startsWith(".") || SKIPPED_DIRECTORIES.has(part))) return;
    const known = this.files.get(relative);
    if (known) known.created ||= created;
    else if (this.files.size < 4 * CAPTURE_LIMITS.filesPerRun) this.files.set(relative, { created });
  }

  /** Whether a path reported by a vendor runtime is new: it does not exist yet, or appeared during this run. */
  private appeared(file: string) {
    const absolute = path.resolve(this.options.workspace, file);
    const known = this.files.get(path.relative(this.options.workspace, absolute).split(path.sep).join("/"));
    if (known) return known.created;
    try { return lstatSync(absolute).birthtimeMs >= this.started; } catch { return true; }
  }

  private onEvent(event: RuntimeEvent, vendor: boolean) {
    if (event.type === "message" && !vendor) {
      if (event.event.type === "assistant") this.answer(event.event.content ?? "");
      const { changes } = event.event;
      if (event.event.type === "tool" && isChangeArtifact(changes)) {
        for (const file of changes.files) if (file.status !== "deleted") this.touched(file.path, file.status === "added");
      }
    } else if (vendor && event.type === "text") {
      if (this.streamed.length + event.delta.length <= CAPTURE_LIMITS.scanChars) this.streamed += event.delta;
    } else if (vendor && event.type === "activity" && !event.nativeEvent) {
      // Text after a tool call belongs to a new message.
      if (this.streamed && !this.streamed.endsWith("\n")) this.streamed += "\n";
      if (event.details?.kind === "fileChange") {
        for (const file of event.details.paths?.slice(0, 50) ?? []) this.touched(file, this.appeared(file));
      }
    }
  }

  private async finish() {
    this.answer(this.streamed);
    const sessionId = this.options.sessionId();
    if (!sessionId || (!this.answers.length && !this.files.size)) return;
    const save = async (document: CapturedDocument, createNew = true) => {
      const content = this.options.scrub(document.content);
      if (!content.trim()) return false;
      const saved = await this.options.store.capture(sessionId, document.key, {
        title: this.options.scrub(document.title), format: document.format, language: document.language, content,
      }, { kind: "auto", runId: this.options.runId, source: document.source, ...(document.path ? { path: document.path } : {}) }, createNew)
        .catch(() => undefined);
      if (saved) this.options.onArtifact(saved.action, saved.artifact);
      return Boolean(saved);
    };
    let files = 0;
    for (const [file, { created }] of this.files) {
      if (files >= CAPTURE_LIMITS.filesPerRun) break;
      const document = await this.readDocument(file).catch(() => undefined);
      // A file that already existed only refreshes the artifact an earlier run made from it.
      if (document && await save(document, created)) files++;
    }
    // The newest answers matter most when a run produced more than it may keep.
    const documents = new Map<string, CapturedDocument>();
    for (const document of this.answers.flatMap(documentsInAnswer)) {
      if (document.key.startsWith("name:") && this.files.has(document.key.slice(5))) continue;
      documents.delete(document.key);
      documents.set(document.key, document);
    }
    for (const document of [...documents.values()].slice(-CAPTURE_LIMITS.blocksPerRun)) await save(document);
  }

  private async readDocument(file: string): Promise<CapturedDocument | undefined> {
    const target = await resolveAllowedToolPath(this.options.workspace, file, this.options.isDenied);
    const info = lstatSync(target);
    if (!info.isFile() || !info.size || info.size > ARTIFACT_LIMITS.contentBytes) return undefined;
    const { content, truncated } = await readCapped(target, ARTIFACT_LIMITS.contentBytes, ARTIFACT_LIMITS.contentBytes,
      { noFollow: true, isPathDenied: this.options.isDenied });
    if (truncated || content.includes("\0")) return undefined;
    return { key: `file:${file}`, title: clip(file), format: "markdown", content, source: "file", path: file };
  }
}
