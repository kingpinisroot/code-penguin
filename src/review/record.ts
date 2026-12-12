// PENGUIN: persisted review records.
//
// A review is saved as one session metadata event, { type: "meta", review }.
// Only the bounded record is stored: never the reviewer's prompt, transcript,
// tool results, patches or REVIEW.md contents. The newest reviews keep their
// findings; older ones keep counts and summary only, so a chat cannot grow
// without bound. Records never move, so event indices stay stable.
import fs from "node:fs/promises";
import { writeSessionEvents, type Session, type SessionEvent } from "../sessions/index.js";
import { REVIEW_LIMITS, SEVERITIES, type Finding, type RejectReason } from "./findings.js";

export const REVIEW_RECORD_VERSION = 1;
export const RECORD_LIMITS = Object.freeze({
  /** Serialized record, leaving headroom under the 64 KiB session event limit. */
  recordBytes: 60 * 1024,
  coverageEntries: 200,
  /** Above this session file size, records are saved without findings. */
  sessionSoftLimitBytes: 4 * 1024 * 1024,
});

export type ReviewStatus = "completed" | "partial" | "cancelled" | "failed";
export type ReviewReason = null | "max_turns" | "output_truncated" | "incomplete_output" | "timeout" | "finding_limit"
  | "stopped" | "provider_error" | "internal_error";

export interface FileCoverage {
  path: string;
  previousPath: string | null;
  kind: string;
  diffs: { staged: boolean; unstaged: boolean };
  review: "reviewed" | "partial" | "skipped";
  reason: null | "truncated" | "binary" | "submodule" | "empty" | "budget" | "reviewer_scope";
}

export interface ReviewRecord {
  version: typeof REVIEW_RECORD_VERSION;
  id: string;
  reviewer: { id: string; name: string; scope: "builtin" | "project" | "user" };
  status: ReviewStatus;
  reason: ReviewReason;
  startedAt: string;
  completedAt: string;
  fingerprint: string;
  /** Content-sensitive signature used for staleness; compared, never interpreted. */
  contentSignature: string;
  branch: { head: string | null; oid: string | null };
  coverage: "full" | "partial";
  changesetTruncated: boolean;
  files: FileCoverage[];
  filesOmitted: number;
  instructions: Array<{ source: string; files: number }>;
  findings: Finding[];
  findingsOmitted: number;
  findingsRemoved: null | "retention" | "session_limit";
  rejected: { total: number; reasons: Partial<Record<RejectReason, number>> };
  summary: string | null;
  model: { provider: string; model: string | null } | null;
  usage: { input: number | null; output: number | null } | null;
  toolCalls: { completed: number; refused: number };
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const relativePath = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 4096 &&
  !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split("/").includes("..");

/** Structural check for records read back from a session file. */
export function isReviewRecord(value: unknown): value is ReviewRecord {
  if (!isObject(value) || value.version !== REVIEW_RECORD_VERSION || typeof value.id !== "string" || !/^rev_[0-9a-f]{24}$/.test(value.id)) return false;
  if (!isObject(value.reviewer) || typeof value.status !== "string" || typeof value.fingerprint !== "string") return false;
  if (!Array.isArray(value.findings) || !Array.isArray(value.files)) return false;
  return value.findings.every((finding) => isObject(finding) && relativePath(finding.path) && typeof finding.id === "string" &&
    Number.isInteger(finding.startLine) && Number.isInteger(finding.endLine) && (SEVERITIES as readonly unknown[]).includes(finding.severity)) &&
    value.files.every((file) => isObject(file) && relativePath(file.path));
}

/** Trim coverage entries until the record fits the event budget. Findings are bounded when accepted. */
export function boundRecord(record: ReviewRecord): ReviewRecord {
  let bounded = record;
  if (bounded.files.length > RECORD_LIMITS.coverageEntries) {
    bounded = { ...bounded, files: bounded.files.slice(0, RECORD_LIMITS.coverageEntries),
      filesOmitted: bounded.filesOmitted + bounded.files.length - RECORD_LIMITS.coverageEntries };
  }
  const size = (value: ReviewRecord) => Buffer.byteLength(JSON.stringify(value));
  while (size(bounded) > RECORD_LIMITS.recordBytes && bounded.files.length) {
    // Skipped entries go first; reviewed files matter more for reading the findings.
    const skipped = bounded.files.map((file) => file.review).lastIndexOf("skipped");
    const drop = skipped >= 0 ? skipped : bounded.files.length - 1;
    bounded = { ...bounded, files: bounded.files.filter((_, index) => index !== drop), filesOmitted: bounded.filesOmitted + 1 };
  }
  if (size(bounded) > RECORD_LIMITS.recordBytes) bounded = withoutFindings(bounded, "session_limit");
  return bounded;
}

export function withoutFindings(record: ReviewRecord, reason: "retention" | "session_limit"): ReviewRecord {
  return record.findings.length ? { ...record, findings: [], findingsRemoved: reason } : record;
}

/**
 * Append a review to the chat. Older reviews beyond the retention window lose
 * their findings in place. Returns the record as saved.
 */
export async function appendReviewRecord(session: Session, review: ReviewRecord): Promise<{ record: ReviewRecord; persistError: null | "session_limit" | "write_failed" }> {
  let record = boundRecord(review);
  const sessionBytes = await fs.stat(session.filePath).then((info) => info.size, () => 0);
  if (sessionBytes + Buffer.byteLength(JSON.stringify(record)) > RECORD_LIMITS.sessionSoftLimitBytes) {
    record = withoutFindings(record, "session_limit");
  }
  const keep = REVIEW_LIMITS.maxReviewsWithFindings - 1;
  try {
    await writeSessionEvents(session, () => [{ type: "meta", review: record, timestamp: new Date().toISOString() }], false, (events) => {
      const withFindings = events.flatMap((event, index) =>
        event.type === "meta" && isReviewRecord(event.review) && event.review.findings.length ? [index] : []);
      const expired = new Set(withFindings.slice(0, Math.max(0, withFindings.length - keep)));
      if (!expired.size) return events;
      return events.map((event, index): SessionEvent => expired.has(index)
        ? { ...event, review: withoutFindings(event.review as ReviewRecord, "retention") } : event);
    });
    return { record, persistError: null };
  } catch (error) {
    const full = error instanceof Error && /exceeds/.test(error.message);
    return { record, persistError: full ? "session_limit" : "write_failed" };
  }
}

/** Saved reviews in a chat, newest first. */
export function savedReviews(events: readonly SessionEvent[], limit: number = REVIEW_LIMITS.maxSavedReviews): ReviewRecord[] {
  const reviews: ReviewRecord[] = [];
  for (let index = events.length - 1; index >= 0 && reviews.length < limit; index--) {
    const event = events[index];
    if (event.type === "meta" && isReviewRecord(event.review)) reviews.push(event.review);
  }
  return reviews;
}

export type StaleReason = null | "changeset" | "content" | "unavailable";

export function staleness(record: Pick<ReviewRecord, "fingerprint" | "contentSignature">,
  current: { repository: boolean; fingerprint: string | null; contentSignature: string | null } | null): { stale: boolean; staleReason: StaleReason } {
  if (!current?.repository) return { stale: true, staleReason: "unavailable" };
  if (current.fingerprint !== record.fingerprint) return { stale: true, staleReason: "changeset" };
  if (current.contentSignature !== record.contentSignature) return { stale: true, staleReason: "content" };
  return { stale: false, staleReason: null };
}
