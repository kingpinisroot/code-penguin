// PENGUIN: Review Workbench routes. See docs/REVIEW_CONTRACT.md.
//
//   GET  /api/review?projectId=&session=   reviewers and saved reviews (with staleness)
//   POST /api/review/run                   run the read-only reviewer; NDJSON stream
//
// The changeset comes from the same implementation as GET /api/git/changes and
// is checked against the caller's fingerprint. Stopping uses POST /api/stop.
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { LlmProvider } from "../llm/provider.js";
import type { ProjectContext } from "../runtime/settings.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { Session } from "../sessions/index.js";
import { matchesAnyGlob } from "../util/glob.js";
import { hunkRanges, REVIEW_LIMITS, type ReviewTarget } from "../review/findings.js";
import { discoverReviewers, loadReviewInstructions, type ReviewerDefinition } from "../review/instructions.js";
import { appendReviewRecord, savedReviews, staleness, type FileCoverage, type ReviewRecord } from "../review/record.js";
import { runReviewer, type ExternalReviewer, type PromptFile } from "../review/run.js";
import { RequestError, record } from "./request.js";
import {
  changesetSignature, gitChangeset, WORKBENCH_EXCLUDED_DIRS, type ChangesetFile, type ChangesetSignature, type WorkbenchScope,
} from "./workbench.js";

export interface ReviewScope {
  projectId: string;
  scope: WorkbenchScope;
  projectContext: ProjectContext;
  /** Read-only sandbox with network blocked, for the reviewer. */
  sandbox: SandboxManager;
}

export interface ReviewRouteContext {
  penguinHome: string;
  sessionById(id: string): Promise<Session>;
  body(request: IncomingMessage): Promise<Record<string, unknown>>;
  json(response: ServerResponse, value: unknown, status?: number): void;
  /** Effective project of a chat (saved or historical). */
  projectOf(session: Session): string;
  /** Workspace, deny list and reviewer sandbox for a project (404 for unknown projects). */
  /** The project's scope, or the chat's worktree when `sessionId` names a worktree chat. */
  reviewScope(projectId: string | null, sessionId?: string): Promise<ReviewScope>;
  /**
   * The chat's own model: its saved selection, or the runtime it uses. A
   * RequestError reaches the client as it is (409 chat_model_required).
   */
  reviewerFor(session: Session, requested?: { provider: string; model: string }): Promise<
    { provider: LlmProvider; model?: string; external?: undefined } | { external: ExternalReviewer; provider?: undefined; model?: undefined }>;
  /** Registers the review as a run of the window (429 run_limit when full). */
  beginRun(projectId: string): { id: string; abort: AbortController; end(): void };
  /** Take the chat's run lease (409 session_busy). */
  claimSession(sessionId: string, runId: string): Promise<() => Promise<void>>;
}

const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function invalid(parameter: string, message: string): never {
  throw new RequestError(400, message, "invalid_parameter", { parameter });
}

/** Reviewer view of the changeset: coverage for every file and the patches it will see. */
export interface PreparedChangeset {
  signature: ChangesetSignature;
  coverage: FileCoverage[];
  files: PromptFile[];
  targets: Map<string, ReviewTarget>;
  skipped: Set<string>;
}

const hasHunks = (patch: string | undefined) => Boolean(patch && /^@@/m.test(patch));

/** Files that may miss the patch budget before no more of the changeset is read. */
const MAX_OVER_BUDGET = 50;

/**
 * Read the changeset through the /api/git/changes implementation, pinned to
 * `fingerprint`, and decide which files the reviewer sees.
 */
export async function prepareChangeset(scope: WorkbenchScope, fingerprint: string, reviewer: ReviewerDefinition): Promise<PreparedChangeset> {
  const signature = await changesetSignature(scope);
  if (!signature.repository) throw new RequestError(409, "The workspace is not a Git repository.", "not_a_git_repository");
  if (signature.fingerprint !== fingerprint) {
    throw new RequestError(409, "The changes differ from the ones you loaded. Reload the changeset and try again.", "changeset_changed");
  }
  if (!signature.status.files.length) throw new RequestError(409, "There are no changes to review.", "empty_changeset");
  const coverage: FileCoverage[] = [];
  const files: PromptFile[] = [];
  const targets = new Map<string, ReviewTarget>();
  const skipped = new Set<string>();
  let patchBytes = 0;
  let overBudget = 0;
  const inScope = (file: string) => !reviewer.paths.length || matchesAnyGlob(file, reviewer.paths);
  const add = (item: ChangesetFile) => {
    const { entry } = item;
    const sides = { staged: hasHunks(item.staged?.patch) ? item.staged! : null, unstaged: hasHunks(item.unstaged?.patch) ? item.unstaged! : null };
    const base = { path: entry.path, previousPath: entry.origPath, kind: entry.kind,
      diffs: { staged: Boolean(sides.staged), unstaged: Boolean(sides.unstaged) } };
    const skip = (reason: FileCoverage["reason"]) => {
      coverage.push({ ...base, diffs: { staged: false, unstaged: false }, review: "skipped", reason });
      skipped.add(entry.path);
    };
    if (!inScope(entry.path)) return skip("reviewer_scope");
    if (entry.submodule) return skip("submodule");
    if (item.staged?.binary || item.unstaged?.binary) return skip("binary");
    if (!sides.staged && !sides.unstaged) return skip("empty");
    const size = Buffer.byteLength(sides.staged?.patch ?? "") + Buffer.byteLength(sides.unstaged?.patch ?? "");
    if (files.length >= REVIEW_LIMITS.maxFiles || patchBytes + size > REVIEW_LIMITS.maxPatchBytes) {
      // Smaller files after it may still fit.
      overBudget++;
      return skip("budget");
    }
    patchBytes += size;
    const truncated = Boolean(sides.staged?.truncated || sides.unstaged?.truncated);
    coverage.push({ ...base, review: truncated ? "partial" : "reviewed", reason: truncated ? "truncated" : null });
    files.push({ path: entry.path, previousPath: entry.origPath, kind: entry.kind,
      staged: sides.staged && { patch: sides.staged.patch, truncated: sides.staged.truncated },
      unstaged: sides.unstaged && { patch: sides.unstaged.patch, truncated: sides.unstaged.truncated } });
    targets.set(entry.path, { path: entry.path, conflicted: entry.conflicted,
      staged: sides.staged && { ranges: hunkRanges(sides.staged.patch) },
      unstaged: sides.unstaged && { ranges: hunkRanges(sides.unstaged.patch) } });
  };
  let cursor: string | null = null;
  let seen = 0;
  do {
    // Page only while files can still be added; the rest are listed from the status as skipped.
    const page = await gitChangeset(scope, { cursor, limit: String(50), fingerprint });
    for (const item of page.files) add(item);
    seen = page.offset + page.files.length;
    cursor = page.nextCursor;
  } while (cursor !== null && overBudget < MAX_OVER_BUDGET && files.length < REVIEW_LIMITS.maxFiles);
  for (const entry of signature.status.files.slice(seen)) {
    coverage.push({ path: entry.path, previousPath: entry.origPath, kind: entry.kind, diffs: { staged: false, unstaged: false },
      review: "skipped", reason: inScope(entry.path) ? "budget" : "reviewer_scope" });
    skipped.add(entry.path);
  }
  const after = await changesetSignature(scope);
  if (after.contentSignature !== signature.contentSignature) {
    throw new RequestError(409, "The changes were edited while the review was being prepared. Reload the changeset and try again.", "changeset_changed");
  }
  if (!files.length) throw new RequestError(422, "None of the changed files can be reviewed.", "nothing_to_review", { files: coverage.slice(0, 200) });
  return { signature, coverage, files, targets, skipped };
}

async function reviewerOptions(ctx: ReviewRouteContext, review: ReviewScope) {
  return {
    workspace: review.scope.workspace, penguinHome: ctx.penguinHome,
    readProject: review.projectContext.loadInstructionFiles !== false, isDenied: review.scope.isDenied,
  };
}

async function listReviews(request: IncomingMessage, response: ServerResponse, url: URL, ctx: ReviewRouteContext) {
  const projectParam = url.searchParams.get("projectId");
  const sessionParam = url.searchParams.get("session");
  if (projectParam !== null && !PROJECT_ID.test(projectParam)) invalid("projectId", "Invalid project ID.");
  if (sessionParam !== null && !SESSION_ID.test(sessionParam)) invalid("session", "Invalid session ID.");
  const session = sessionParam === null ? undefined : await ctx.sessionById(sessionParam);
  const sessionProject = session ? ctx.projectOf(session) : undefined;
  if (session && projectParam !== null && sessionProject !== projectParam) {
    throw new RequestError(409, "This chat belongs to another project.", "project_mismatch");
  }
  const review = await ctx.reviewScope(projectParam ?? sessionProject ?? null, session?.id);
  const { reviewers, invalid: invalidReviewers } = await discoverReviewers(await reviewerOptions(ctx, review));
  const records = session ? savedReviews(session.events) : [];
  const current = records.length ? await changesetSignature(review.scope).catch(() => null) : null;
  ctx.json(response, {
    projectId: review.projectId, sessionId: session?.id ?? null,
    reviewers: reviewers.map(({ instructions: _instructions, ...summary }) => summary),
    invalidReviewers,
    reviews: records.map((item) => ({ ...item, ...staleness(item, current) })),
    limits: { ...REVIEW_LIMITS },
  });
}

async function runReview(request: IncomingMessage, response: ServerResponse, ctx: ReviewRouteContext) {
  const input = record(await ctx.body(request));
  if (typeof input.projectId !== "string" || !PROJECT_ID.test(input.projectId)) invalid("projectId", "Choose a project.");
  if (typeof input.session !== "string" || !SESSION_ID.test(input.session)) invalid("session", "Choose a chat to store the review.");
  if (typeof input.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(input.fingerprint)) {
    invalid("fingerprint", "fingerprint must come from GET /api/git/changes.");
  }
  if (input.reviewer !== undefined && (typeof input.reviewer !== "string" || !input.reviewer || input.reviewer.length > 200)) {
    invalid("reviewer", "Choose a reviewer from GET /api/review.");
  }
  if (input.focus !== undefined && (typeof input.focus !== "string" || input.focus.length > REVIEW_LIMITS.maxFocusChars)) {
    invalid("focus", `focus must be text of at most ${REVIEW_LIMITS.maxFocusChars} characters.`);
  }
  let requested: { provider: string; model: string } | undefined;
  if (input.model !== undefined) {
    if (!input.model || typeof input.model !== "object" || Array.isArray(input.model)) {
      invalid("model", "model must be an object with a provider and a model.");
    }
    const { provider, model } = record(input.model);
    if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) {
      invalid("model", "model must name a provider and a model.");
    }
    requested = { provider: provider as string, model: model as string };
  }
  const projectId = input.projectId as string;
  const fingerprint = input.fingerprint as string;
  const focus = typeof input.focus === "string" && input.focus.trim() ? input.focus.trim() : undefined;
  const session = await ctx.sessionById(input.session as string);
  if (ctx.projectOf(session) !== projectId) throw new RequestError(409, "This chat belongs to another project.", "project_mismatch");

  const run = ctx.beginRun(projectId);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await ctx.claimSession(session.id, run.id);
    const review = await ctx.reviewScope(projectId, session.id);
    const { reviewers, invalid: invalidReviewers } = await discoverReviewers(await reviewerOptions(ctx, review));
    const reviewerId = (input.reviewer as string | undefined) ?? "default";
    const reviewer = reviewers.find(({ id }) => id === reviewerId);
    if (!reviewer) {
      const broken = invalidReviewers.find(({ id }) => id === reviewerId);
      if (broken) throw new RequestError(400, "This reviewer definition is invalid.", "invalid_reviewer", { error: broken.error });
      throw new RequestError(400, "Unknown reviewer.", "unknown_reviewer");
    }
    const changeset = await prepareChangeset(review.scope, fingerprint, reviewer);
    const { instructions, omitted: _omitted } = await loadReviewInstructions({
      ...await reviewerOptions(ctx, review), files: changeset.files.map(({ path }) => path), excludedDirectories: WORKBENCH_EXCLUDED_DIRS,
    });
    let route: Awaited<ReturnType<ReviewRouteContext["reviewerFor"]>>;
    try { route = await ctx.reviewerFor(session, requested); }
    catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(503, "No model provider is available for this chat.", "provider_unavailable");
    }
    if (run.abort.signal.aborted || response.destroyed) return;

    const reviewId = `rev_${randomBytes(12).toString("hex")}`;
    const startedAt = new Date().toISOString();
    const send = (type: string, data?: unknown) => {
      if (!response.destroyed && !response.writableEnded) response.write(JSON.stringify({ type, data, at: Date.now() }) + "\n");
    };
    response.on("close", () => run.abort.abort());
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
    const coverageEvent = changeset.coverage.slice(0, 200);
    const reviewerInfo = { id: reviewer.id, name: reviewer.name, scope: reviewer.scope };
    const instructionSources = instructions.map(({ source, files }) => ({ source, files }));
    send("started", {
      id: run.id, reviewId, sessionId: session.id, projectId: review.projectId, fingerprint, reviewer: reviewerInfo,
      files: coverageEvent, filesOmitted: changeset.coverage.length - coverageEvent.length,
      changesetTruncated: changeset.signature.status.truncated, instructions: instructionSources, limits: { ...REVIEW_LIMITS },
    });
    let rejectedEvents = 0;
    const outcome = await runReviewer({
      workspace: review.scope.workspace, penguinHome: ctx.penguinHome, provider: route.provider, model: route.model, external: route.external,
      sandbox: review.sandbox, reviewer, instructions, focus, fingerprint, files: changeset.files,
      targets: changeset.targets, skipped: changeset.skipped, projectContext: review.projectContext, signal: run.abort.signal,
      onFinding: (finding) => send("finding", { reviewId, finding }),
      onRejected: (rejection) => { if (rejectedEvents++ < REVIEW_LIMITS.maxRejectedEvents) send("finding_rejected", { reviewId, ...rejection }); },
      onActivity: (activity) => send("activity", activity),
      onStatus: (status) => send("run_status", status),
    });
    const { error, detail, ...result } = outcome;
    const partialCoverage = changeset.signature.status.truncated || changeset.coverage.some(({ review: state }) => state !== "reviewed");
    const draft: ReviewRecord = {
      version: 1, id: reviewId, reviewer: reviewerInfo, ...result, startedAt, completedAt: new Date().toISOString(),
      fingerprint, contentSignature: changeset.signature.contentSignature!,
      branch: { head: changeset.signature.status.branch?.head ?? null, oid: changeset.signature.status.branch?.oid ?? null },
      coverage: partialCoverage ? "partial" : "full", changesetTruncated: changeset.signature.status.truncated,
      files: changeset.coverage, filesOmitted: 0, instructions: instructionSources, findingsRemoved: null,
    };
    const saved = await appendReviewRecord(session, draft);
    const current = await changesetSignature(review.scope).catch(() => null);
    if (error) send("error", detail ? `${error} ${detail}` : error);
    send("review", { review: saved.record, ...staleness(saved.record, current), persisted: saved.persistError === null,
      persistError: saved.persistError });
    send("finished", { code: outcome.status === "failed" ? 1 : 0, stopped: outcome.status === "cancelled" });
    response.end();
  } finally {
    try { await release?.(); }
    finally { run.end(); }
  }
}

/** Returns true when the route was handled. */
export async function handleReviewRoute(request: IncomingMessage, response: ServerResponse, url: URL, ctx: ReviewRouteContext): Promise<boolean> {
  if (url.pathname === "/api/review" && request.method === "GET") {
    await listReviews(request, response, url, ctx);
    return true;
  }
  if (url.pathname === "/api/review/run" && request.method === "POST") {
    await runReview(request, response, ctx);
    return true;
  }
  return false;
}
