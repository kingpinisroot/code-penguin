// PENGUIN: what the user approved when they trusted a project, and whether its control files still say the same.
//
// The trust list names folders. This store adds what those folders contained: an owner-only record per project folder in
// PENGUIN_HOME/trust-reviews, out of reach of sandboxed agents. When the control files (project-control.ts) differ from
// the record, the project's settings are on hold until the user reviews the change; its restrictions keep applying
// (project-limits.ts). A missing or damaged record can only lead to a review, never to an approval of unseen changes.
//
// Forced trust (--trust-project, PENGUIN_TRUST_PROJECT) applies to every project without a decision per folder and is
// not checked.
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { unifiedDiff } from "../util/diff.js";
import { isInside } from "../util/pathContainment.js";
import { readProjectSettings, type PenguinConfig, type ProjectTrustState } from "./index.js";
import { CONTROL_LIMITS, ControlLimitError, fingerprintOf, scanProjectControl, settingsHash, type ControlEntry, type ControlSnapshot } from "./project-control.js";
import { limitsOf } from "./project-limits.js";
import { isPlainObject } from "./validate.js";

export const TRUST_REVIEWS_DIR_NAME = "trust-reviews";
/** Records kept. Beyond that, those of folders that no longer exist go. */
const MAX_RECORDS = 300;
/** Files named in a review, and diff text shown per file and in total. */
const REVIEW_LIMITS = Object.freeze({ files: 200, diffChars: 64 * 1024, totalDiffChars: 512 * 1024 });

/** A folder whose trust is in question. */
export interface TrustSubject {
  penguinHome: string;
  /** The folder a run works in. */
  workspace: string;
  /** Its trust, from `projectTrust`; for a chat worktree the trust of its project folder. */
  trust: ProjectTrustState;
}

export interface TrustReview {
  /** Real path of the reviewed folder. */
  workspace: string;
  /**
   * `changed`: control files differ from the approved ones. `unrecorded`: they changed after the folder was trusted, but
   * no record says what was approved. `too_many_files`, `unreadable`: they cannot be compared, so they cannot be approved.
   */
  reason: "changed" | "unrecorded" | "too_many_files" | "unreadable";
  /** Identifies the current content; an approval must name it. */
  fingerprint: string | null;
  /** The first changed files, relative to the folder. */
  files: { path: string; change: "added" | "changed" | "removed" }[];
  fileCount: number;
}

export interface TrustReviewDetails extends TrustReview {
  files: (TrustReview["files"][number] & {
    /** Unified diff against the approved content, without secrets; absent when it cannot be shown. */
    diff?: string;
    note?: string;
  })[];
}

interface TrustRecord {
  version: 1;
  workspace: string;
  /** The project folder, for a chat worktree. */
  project?: string;
  approvedAt: string;
  files: Record<string, ControlEntry>;
  limits: Partial<PenguinConfig>;
}

export interface TrustCheck {
  /** The change to review; undefined when the project's settings may be used as they are, or when it is not trusted. */
  review?: TrustReview;
  /** Restrictions to keep while the review is open: of the approved and of the current settings. */
  held: Partial<PenguinConfig>[];
}

const recordFile = (penguinHome: string, workspace: string) =>
  path.join(penguinHome, TRUST_REVIEWS_DIR_NAME, `${createHash("sha256").update(workspace).digest("hex")}.json`);

async function readRecord(file: string): Promise<TrustRecord | undefined> {
  try {
    const record = JSON.parse(await readFile(file, "utf8")) as TrustRecord;
    const valid = record.version === 1 && typeof record.workspace === "string" && isPlainObject(record.files) && isPlainObject(record.limits) &&
      Object.values(record.files).every((entry) => isPlainObject(entry) && typeof entry.hash === "string" &&
        (entry.text === undefined || typeof entry.text === "string"));
    return valid ? record : undefined;
  } catch { return undefined; }
}

let writes: Promise<unknown> = Promise.resolve();
/** Record changes happen one after another in this process. */
function serially<T>(action: () => Promise<T>): Promise<T> {
  const result = writes.then(action);
  writes = result.catch(() => undefined);
  return result;
}

async function writeRecord(penguinHome: string, record: TrustRecord): Promise<void> {
  const directory = path.join(penguinHome, TRUST_REVIEWS_DIR_NAME);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const file = recordFile(penguinHome, record.workspace);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
  const names = await readdir(directory);
  if (names.length <= MAX_RECORDS) return;
  await removeRecords(penguinHome, async ({ workspace }) => !(await stat(workspace).then(() => true, () => false)));
}

/** Delete the records for which `obsolete` holds, and unreadable ones. */
async function removeRecords(penguinHome: string, obsolete: (record: TrustRecord) => boolean | Promise<boolean>): Promise<void> {
  const directory = path.join(penguinHome, TRUST_REVIEWS_DIR_NAME);
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(directory, name);
    const record = await readRecord(file);
    if (!record || await obsolete(record)) await rm(file, { force: true });
  }
}

async function currentLimits(workspace: string): Promise<Partial<PenguinConfig>> {
  try {
    const settings: unknown = JSON.parse(await readProjectSettings(workspace) ?? "{}");
    return isPlainObject(settings) ? limitsOf(settings as Partial<PenguinConfig>) : {};
  } catch { return {}; } // loadConfig reports invalid settings.
}

/** Text to keep for later reviews, up to a total. */
function recordedFiles(entries: ControlSnapshot["entries"]): Record<string, ControlEntry> {
  let room = CONTROL_LIMITS.totalTextBytes;
  return Object.fromEntries([...entries].map(([file, { hash, text }]) => {
    room -= text?.length ?? 0;
    return [file, text !== undefined && room >= 0 ? { hash, text } : { hash }];
  }));
}

const approve = async ({ penguinHome, trust }: TrustSubject, { workspace, entries }: ControlSnapshot) =>
  writeRecord(penguinHome, { version: 1, workspace, ...(trust.workspace === workspace ? {} : { project: trust.workspace }),
    approvedAt: new Date().toISOString(), files: recordedFiles(entries), limits: await currentLimits(workspace) });

/** The check with what it compared; undefined when nothing has to be compared. */
async function compare(subject: TrustSubject) {
  const { penguinHome, workspace, trust } = subject;
  if (!trust.trusted || trust.environment) return undefined;
  const real = await realpath(workspace).catch(() => undefined);
  if (!real) return undefined;
  const record = await readRecord(recordFile(penguinHome, real));
  let snapshot: ControlSnapshot;
  try { snapshot = await scanProjectControl(real, trust.folder); }
  catch (error) {
    return { record, review: { workspace: real, reason: error instanceof ControlLimitError ? "too_many_files" : "unreadable",
      fingerprint: null, files: [], fileCount: 0 } satisfies TrustReview };
  }
  const approved = new Map(Object.entries(record?.files ?? {}));
  if (record && fingerprintOf(approved) === snapshot.fingerprint) return { record, snapshot };
  // A chat worktree starts from the project's files, and may take over what the user approved there.
  let project: TrustRecord | undefined;
  if (trust.workspace !== real) {
    await checkTrust({ ...subject, workspace: trust.workspace });
    project = await readRecord(recordFile(penguinHome, trust.workspace));
  }
  const changed = [...new Set([...approved.keys(), ...snapshot.entries.keys()])].sort().filter((file) => {
    const now = snapshot.entries.get(file)?.hash;
    return now !== approved.get(file)?.hash && !(project && now === project.files[file]?.hash);
  });
  const trustedAt = Date.parse(trust.trustedAt ?? "");
  // Without a record, only files that have not been touched since the decision count as seen.
  if (!changed.length || (!record && !project && snapshot.changedAt <= trustedAt)) return { record, project, snapshot, adopt: true };
  const review: TrustReview = {
    workspace: real, reason: record ?? project ? "changed" : "unrecorded", fingerprint: snapshot.fingerprint,
    files: changed.slice(0, REVIEW_LIMITS.files).map((file) => ({ path: file,
      change: !snapshot.entries.has(file) ? "removed" : approved.has(file) || project?.files[file] ? "changed" : "added" })),
    fileCount: changed.length,
  };
  return { record, project, snapshot, review };
}

/** Whether the project's control files are the approved ones. Records what needs no review, so that later changes show. */
export async function checkTrust(subject: TrustSubject): Promise<TrustCheck> {
  const found = await compare(subject);
  if (!found) return { held: [] };
  const { record, project, snapshot, review } = found;
  if (review) return { review, held: [record?.limits, project?.limits, await currentLimits(review.workspace)].filter((item) => item !== undefined) };
  // Without the record the next check decides again, by the same rules.
  if (found.adopt) await serially(() => approve(subject, snapshot)).catch(() => undefined);
  return { held: [] };
}

/** Bidirectional and invisible characters could make a change look like another one. */
const visible = (text: string) => text.replace(/[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
  (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The open review with the changes of each file; undefined when there is nothing to review. */
export async function trustReviewDetails(subject: TrustSubject): Promise<TrustReviewDetails | undefined> {
  const found = await compare(subject);
  if (!found?.review) return undefined;
  const { record, project, snapshot, review } = found;
  let room = REVIEW_LIMITS.totalDiffChars;
  return { ...review, files: review.files.map((file) => {
    const before = record?.files[file.path] ?? project?.files[file.path];
    const after = snapshot?.entries.get(file.path);
    if ((before && before.text === undefined) || (after && after.text === undefined)) {
      return { ...file, note: "The content cannot be shown (binary, too large or unreadable)." };
    }
    const { hunks } = unifiedDiff(visible(before?.text ?? ""), visible(after?.text ?? ""));
    if (!hunks) return { ...file, note: before && after ? "A hidden value (such as a token) or the file's executable bit changed." : "The file is empty." };
    if (hunks.length > REVIEW_LIMITS.diffChars || hunks.length > room) return { ...file, note: "The change is too long to show here. Open the file to read it." };
    room -= hunks.length;
    return { ...file, diff: hunks };
  }) };
}

/** Approve the content the user has seen. Refuses when the files changed again in the meantime. */
export async function approveTrustReview(subject: TrustSubject, fingerprint: string): Promise<boolean> {
  return serially(async () => {
    const found = await compare(subject);
    if (!found?.snapshot || found.snapshot.fingerprint !== fingerprint) return false;
    if (found.review || found.adopt) await approve(subject, found.snapshot);
    return true;
  });
}

/** Record a folder's content at the moment the user trusts it. */
export async function recordTrust(subject: TrustSubject): Promise<void> {
  const real = await realpath(subject.workspace);
  await serially(async () => {
    // The next check reports a folder that cannot be scanned.
    const snapshot = await scanProjectControl(real, subject.trust.folder).catch(() => undefined);
    if (snapshot) await approve(subject, snapshot);
  });
}

/** Forget what was approved in a folder that is no longer trusted, and in every folder below it. */
export async function forgetTrust(penguinHome: string, folder: string): Promise<void> {
  await serially(() => removeRecords(penguinHome, ({ workspace, project }) => isInside(folder, project ?? workspace)));
}

/**
 * Let the app change a control file for the user. When everything was approved before, the new content of this one file is
 * approved with it; any other change still needs its review.
 */
export async function writeApproved(subject: TrustSubject, file: string, write: () => Promise<{ previous: string | undefined; content: string }>): Promise<void> {
  const before = await checkTrust(subject);
  const { previous, content } = await write();
  if (before.review || !subject.trust.trusted || subject.trust.environment) return;
  await serially(async () => {
    const found = await compare(subject);
    if (found?.review && found.snapshot && found.review.fileCount === 1 && found.review.files[0]!.path === file &&
        found.record?.files[file]?.hash === settingsHash(previous) && found.snapshot.entries.get(file)?.hash === settingsHash(content)) {
      await approve(subject, found.snapshot);
    }
  });
}
