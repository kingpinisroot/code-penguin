import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { FindingCollector, hunkRanges, REVIEW_LIMITS, validateFinding } from "../../src/review/findings.ts";
import { DEFAULT_REVIEWER, discoverReviewers, loadReviewInstructions, parseReviewerDefinition } from "../../src/review/instructions.ts";
import { appendReviewRecord, boundRecord, isReviewRecord, RECORD_LIMITS, savedReviews, staleness } from "../../src/review/record.ts";
import { appendSessionEvent, createSession, editSessionMessage, loadSession } from "../../src/sessions/index.ts";
import { buildReviewPrompt, REVIEWER_ROLE } from "../../src/review/run.ts";

async function temp(t, prefix = "penguin-review-") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const FINGERPRINT = "a".repeat(64);
const PATCH = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n+C\n c\n@@ -20,2 +21,3 @@ fn\n x\n+y\n z\n";
const targets = new Map([
  ["src/app.ts", { path: "src/app.ts", conflicted: false, staged: null, unstaged: { ranges: hunkRanges(PATCH) } }],
  ["both.ts", { path: "both.ts", conflicted: false, staged: { ranges: hunkRanges("@@ -1 +1 @@\n-a\n+b\n") }, unstaged: { ranges: hunkRanges("@@ -1 +1,2 @@\n b\n+c\n") } }],
  ["gone.ts", { path: "gone.ts", conflicted: false, staged: null, unstaged: { ranges: hunkRanges("@@ -1,2 +0,0 @@\n-a\n-b\n") } }],
  ["merge.ts", { path: "merge.ts", conflicted: true, staged: null, unstaged: { ranges: hunkRanges("@@@ -1,1 -1,1 +1,2 @@@\n++x\n  y\n") } }],
]);
const skipped = new Set(["image.png"]);
const base = { path: "src/app.ts", diff: "unstaged", side: "new", startLine: 2, severity: "high", title: "Wrong value", scenario: "Input b returns B." };
const check = (overrides) => validateFinding({ ...base, ...overrides }, FINGERPRINT, targets, skipped);

test("hunk ranges follow the lines present in a patch, including truncated and combined diffs", () => {
  assert.deepEqual(hunkRanges(PATCH), { old: [{ start: 1, end: 3 }, { start: 20, end: 21 }], new: [{ start: 1, end: 4 }, { start: 21, end: 23 }] });
  // A patch cut inside a hunk only covers the lines that were kept.
  assert.deepEqual(hunkRanges("@@ -1,10 +1,12 @@\n a\n+b\n c\n").new, [{ start: 1, end: 3 }]);
  assert.deepEqual(hunkRanges("@@ -0,0 +1,2 @@\n+a\n+b\n"), { old: [], new: [{ start: 1, end: 2 }] });
  assert.deepEqual(hunkRanges("@@@ -1,3 -1,3 +1,4 @@@\n  a\n++b\n +c\n- d\n+ e\n").new, [{ start: 1, end: 4 }]);
  assert.deepEqual(hunkRanges("Binary files a/x and b/x differ\n"), { old: [], new: [] });
});

test("findings are validated against the reviewed patches", () => {
  const ok = check({ endLine: 9, cwe: 79 });
  assert.ok("finding" in ok);
  assert.match(ok.finding.id, /^f_[0-9a-f]{16}$/);
  assert.deepEqual({ ...ok.finding, id: undefined }, { ...base, id: undefined, endLine: 4, cwe: "CWE-79", suggestedFix: null, redacted: false },
    "endLine is clamped to the hunk; numeric CWE is normalized");
  assert.equal(check({}).finding.id, check({ title: "  wrong   VALUE " }).finding.id, "IDs ignore case and spacing in titles");
  assert.notEqual(check({}).finding.id, check({ startLine: 3 }).finding.id);
  assert.notEqual(check({}).finding.id, validateFinding({ ...base }, "b".repeat(64), targets, skipped).finding.id);
  assert.equal(check({ diff: undefined }).finding.diff, "unstaged", "the only patch is inferred");
  assert.equal(validateFinding({ ...base, path: "./gone.ts", diff: undefined, side: undefined, startLine: "2" }, FINGERPRINT, targets, skipped).finding.side, "old");
  assert.equal(validateFinding({ ...base, path: "both.ts", diff: "staged", startLine: 1, line: 9 }, FINGERPRINT, targets, skipped).finding.startLine, 1);
  assert.equal(validateFinding({ ...base, path: "merge.ts", startLine: 2 }, FINGERPRINT, targets, skipped).finding.side, "new");

  const rejected = (overrides, reason, field = null) => {
    const result = check(overrides);
    assert.ok("rejection" in result, JSON.stringify(overrides));
    assert.equal(result.rejection.reason, reason, JSON.stringify(overrides));
    assert.equal(result.rejection.field, field, JSON.stringify(overrides));
  };
  for (const path of ["/etc/passwd", "../src/app.ts", ".env", "src/other.ts", "C:\\x"]) rejected({ path }, "unknown_file");
  rejected({ path: "image.png" }, "file_not_reviewed");
  rejected({ path: 7 }, "invalid_field", "path");
  rejected({ path: "both.ts", diff: undefined, startLine: 1 }, "invalid_field", "diff");
  rejected({ diff: "staged" }, "invalid_field", "diff");
  rejected({ side: "left" }, "invalid_field", "side");
  rejected({ path: "merge.ts", side: "old", startLine: 1 }, "invalid_field", "side");
  rejected({ startLine: 0 }, "invalid_field", "startLine");
  rejected({ startLine: 2.5 }, "invalid_field", "startLine");
  rejected({ startLine: 3, endLine: 2 }, "invalid_field", "endLine");
  rejected({ startLine: 10 }, "outside_diff");
  rejected({ side: "old", startLine: 4 }, "outside_diff");
  rejected({ severity: "urgent" }, "invalid_field", "severity");
  rejected({ cwe: "XSS" }, "invalid_field", "cwe");
  rejected({ title: "   " }, "invalid_field", "title");
  rejected({ scenario: undefined }, "invalid_field", "scenario");
  rejected({ suggestedFix: 4 }, "invalid_field", "suggestedFix");
  assert.equal(validateFinding("text", FINGERPRINT, targets, skipped).rejection.reason, "invalid_json");

  const long = check({ title: "t".repeat(500), scenario: "s\u0007".repeat(2000), suggestedFix: "  " }).finding;
  assert.equal(long.title.length, 200);
  assert.ok(long.title.endsWith("…"));
  assert.equal(long.scenario.length, 1200);
  assert.ok(!long.scenario.includes("\u0007"), "control characters are removed");
  assert.equal(long.suggestedFix, null);
  const secret = check({ scenario: "Leaks api_key = sk-livesecret1234567890 in logs", suggestedFix: "Drop AKIAABCDEFGHIJKLMNOP" }).finding;
  assert.equal(secret.redacted, true);
  assert.ok(!JSON.stringify(secret).includes("sk-livesecret1234567890"));
  assert.ok(!JSON.stringify(secret).includes("AKIAABCDEFGHIJKLMNOP"));
});

test("the collector parses streamed and committed output once, bounds findings and records rejections", () => {
  const accepted = [];
  const rejections = [];
  const collector = new FindingCollector(FINGERPRINT, targets, skipped, { onFinding: (f) => accepted.push(f), onRejected: (r) => rejections.push(r) });
  const line = (overrides = {}) => `FINDING ${JSON.stringify({ ...base, ...overrides })}`;
  const content = [
    "Looking at the changes.",
    line(),
    `- \`${line({ startLine: 3, title: "Second" })}\``,
    "FINDING {not json}",
    line({ path: "/etc/passwd" }),
    line(),
    `FINDING ${"x".repeat(REVIEW_LIMITS.maxLineBytes + 10)}`,
    "REVIEW_COMPLETE {\"summary\":\"Two problems; token = abcdefghijkl leaked.\"}",
  ].join("\n");
  // Stream in uneven chunks, then commit the same text.
  for (let index = 0; index < content.length; index += 97) collector.delta(content.slice(index, index + 97));
  assert.equal(accepted.length, 2, "complete lines are accepted while streaming");
  collector.message(content);
  assert.deepEqual(accepted.map(({ startLine }) => startLine), [2, 3]);
  assert.deepEqual(rejections.map(({ reason }) => reason), ["invalid_json", "unknown_file", "duplicate", "too_large"]);
  assert.deepEqual(collector.rejected, { total: 4, reasons: { invalid_json: 1, unknown_file: 1, duplicate: 1, too_large: 1 } });
  assert.equal(collector.completed, true);
  assert.match(collector.summary, /^Two problems; token = \[redacted\]/);

  // The count limit drops further valid findings without rejecting them.
  const many = new FindingCollector(FINGERPRINT, targets, skipped, { onFinding() {}, onRejected() {} });
  many.message(Array.from({ length: REVIEW_LIMITS.maxFindings + 5 }, (_, index) => line({ title: `Finding ${index}` })).join("\n"));
  assert.equal(many.findings.length, REVIEW_LIMITS.maxFindings);
  assert.equal(many.findingsOmitted, 5);
  assert.equal(many.completed, false);
  // So does the byte budget.
  const large = new FindingCollector(FINGERPRINT, targets, skipped, { onFinding() {}, onRejected() {} });
  large.message(Array.from({ length: 40 }, (_, index) => line({ title: `Big ${index}`, scenario: "s".repeat(1200), suggestedFix: "f".repeat(1200) })).join("\n"));
  assert.ok(large.findings.length < 40 && large.findings.length > 10);
  assert.ok(Buffer.byteLength(JSON.stringify(large.findings)) <= REVIEW_LIMITS.maxFindingBytes);
  assert.equal(large.findings.length + large.findingsOmitted, 40);
});

test("reviewer definitions can only narrow tools and are validated", () => {
  const valid = parseReviewerDefinition("---\nname: Security\ndescription: Injection\npaths:\n  - src/**\n  - \"*.sql\"\ntools: [readFile, grep]\nmaxTurns: 7\n---\nFind injection.\n",
    "security", "project", ".penguin/reviewers/security.md");
  assert.deepEqual(valid, { id: "project:security", name: "Security", description: "Injection", scope: "project",
    source: ".penguin/reviewers/security.md", paths: ["src/**", "*.sql"], tools: ["readFile", "grep"], maxTurns: 7, instructions: "Find injection." });
  const error = (content) => parseReviewerDefinition(content, "x", "user", "~penguin/reviewers/x.md").error;
  assert.match(error("---\ntools: [readFile, bash]\n---\nbody"), /bash is not allowed/);
  assert.match(error("---\ntools: [writeFile]\n---\nbody"), /writeFile is not allowed/);
  assert.match(error("---\nmaxTurns: 0\n---\nbody"), /maxTurns/);
  assert.match(error("---\nmaxTurns: 41\n---\nbody"), /maxTurns/);
  assert.match(error("---\npaths: [\"{a\"]\n---\nbody"), /Invalid glob/);
  assert.match(error("---\nname: x\n---\n"), /needs instructions/);
  assert.match(error(`---\nname: ${"n".repeat(81)}\n---\nbody`), /name/);
  assert.equal(parseReviewerDefinition("Just instructions.", "plain", "user", "s").tools.length, 4);
  assert.deepEqual(DEFAULT_REVIEWER.tools, ["readFile", "glob", "grep", "listFiles"]);
});

test("reviewer discovery reads project and user definitions safely", async (t) => {
  const root = await temp(t);
  const workspace = join(root, "ws");
  const home = join(root, "home");
  await mkdir(join(workspace, ".penguin", "reviewers"), { recursive: true });
  await mkdir(join(home, "reviewers"), { recursive: true });
  await writeFile(join(workspace, ".penguin", "reviewers", "api.md"), "---\nname: API\n---\nCheck the API.\n");
  await writeFile(join(workspace, ".penguin", "reviewers", "bad name.md"), "x");
  await writeFile(join(workspace, ".penguin", "reviewers", "shell.md"), "---\ntools: [bash]\n---\nRun things.\n");
  await writeFile(join(workspace, ".penguin", "reviewers", "huge.md"), `body ${"x".repeat(40 * 1024)}`);
  await writeFile(join(root, "outside.md"), "Outside instructions.");
  await symlink(join(root, "outside.md"), join(workspace, ".penguin", "reviewers", "linked.md"));
  await writeFile(join(home, "reviewers", "strict.md"), "Be strict.");
  const options = { workspace, penguinHome: home, readProject: true, isDenied: () => false };
  const { reviewers, invalid } = await discoverReviewers(options);
  assert.deepEqual(reviewers.map(({ id }) => id), ["default", "project:api", "user:strict"]);
  assert.deepEqual(invalid.map(({ source, error }) => [source, error.split(" ")[0]]).sort(), [
    [".penguin/reviewers/bad name.md", "The"], [".penguin/reviewers/huge.md", "The"],
    [".penguin/reviewers/linked.md", "Symlinks"], [".penguin/reviewers/shell.md", "Reviewers"]]);
  assert.ok(!JSON.stringify({ reviewers, invalid }).includes(root), "no absolute paths");
  assert.deepEqual((await discoverReviewers({ ...options, readProject: false })).reviewers.map(({ id }) => id), ["default", "user:strict"]);
  const denied = await discoverReviewers({ ...options, isDenied: (file) => file.endsWith("api.md") });
  assert.equal(denied.invalid.find(({ id }) => id === "project:api").error, "This path is protected.");

  // A symlinked reviewers folder is ignored.
  await rm(join(workspace, ".penguin", "reviewers"), { recursive: true });
  await mkdir(join(root, "elsewhere"));
  await writeFile(join(root, "elsewhere", "evil.md"), "Evil.");
  await symlink(join(root, "elsewhere"), join(workspace, ".penguin", "reviewers"));
  assert.deepEqual((await discoverReviewers(options)).reviewers.map(({ id }) => id), ["default", "user:strict"]);
});

test("REVIEW.md files apply by folder in a fixed order with strict path checks", async (t) => {
  const root = await temp(t);
  const workspace = join(root, "ws");
  const home = join(root, "home");
  for (const dir of ["src/api", "src/ui", "node_modules/pkg", "secret", "docs"]) await mkdir(join(workspace, dir), { recursive: true });
  await mkdir(home);
  await writeFile(join(home, "REVIEW.md"), "User guidance.");
  await writeFile(join(workspace, "REVIEW.md"), "Root guidance.");
  await writeFile(join(workspace, "src", "REVIEW.md"), "Source guidance.");
  await writeFile(join(workspace, "src", "api", "REVIEW.md"), "---\npaths: [\"*.sql\"]\n---\nSQL guidance.");
  await writeFile(join(workspace, "src", "ui", "REVIEW.md"), "UI guidance.");
  await writeFile(join(workspace, "node_modules", "pkg", "REVIEW.md"), "Dependency guidance.");
  await writeFile(join(workspace, "secret", "REVIEW.md"), "Secret guidance.");
  await writeFile(join(workspace, "docs", "REVIEW.md"), "x".repeat(33 * 1024));
  await mkdir(join(root, "linked"));
  await writeFile(join(root, "linked", "REVIEW.md"), "Linked guidance.");
  await symlink(join(root, "linked"), join(workspace, "src", "link"));
  const files = ["src/api/query.sql", "src/api/handler.ts", "src/main.ts", "src/link/x.ts", "node_modules/pkg/index.js", "secret/a.txt", "docs/a.md", "top.txt"];
  const options = { workspace, penguinHome: home, readProject: true, files, excludedDirectories: new Set(["node_modules"]),
    isDenied: (file) => file.includes(`${join(workspace, "secret")}`) };
  const { instructions, omitted } = await loadReviewInstructions(options);
  assert.deepEqual(instructions.map(({ source, files: count, body }) => [source, count, body]), [
    ["~penguin/REVIEW.md", 8, "User guidance."],
    ["REVIEW.md", 8, "Root guidance."],
    ["src/REVIEW.md", 4, "Source guidance."],
    ["src/api/REVIEW.md", 1, "SQL guidance."],
  ], "user first, then by depth; scoped by folder and paths; symlinked, excluded, denied and oversized files skipped");
  assert.equal(omitted, 0);
  const projectOff = await loadReviewInstructions({ ...options, readProject: false });
  assert.deepEqual(projectOff.instructions.map(({ source }) => source), ["~penguin/REVIEW.md"]);

  const prompt = buildReviewPrompt({ reviewer: DEFAULT_REVIEWER, instructions, focus: "Check SQL.", files: [
    { path: "src/main.ts", previousPath: null, kind: "modified", staged: null, unstaged: { patch: "@@ -1 +1 @@\n-a\n+b\n", truncated: true } },
  ] });
  const order = ["REVIEWER: Code review", "~penguin/REVIEW.md", "--- REVIEW.md ---", "src/api/REVIEW.md", "FOCUS FROM THE USER", "<changeset>", "[TRUNCATED"];
  const positions = order.map((marker) => prompt.indexOf(marker));
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])), positions.join());
  assert.match(REVIEWER_ROLE, /cannot modify files, run commands/);
});

function record(overrides = {}) {
  return {
    version: 1, id: `rev_${"0".repeat(24)}`, reviewer: { id: "default", name: "Code review", scope: "builtin" }, status: "completed", reason: null,
    startedAt: "2026-12-12T00:00:00.000Z", completedAt: "2026-12-12T00:01:00.000Z", fingerprint: FINGERPRINT, contentSignature: "c".repeat(64),
    branch: { head: "main", oid: null }, coverage: "full", changesetTruncated: false,
    files: [{ path: "src/app.ts", previousPath: null, kind: "modified", diffs: { staged: false, unstaged: true }, review: "reviewed", reason: null }],
    filesOmitted: 0, instructions: [], findings: [check({}).finding], findingsOmitted: 0, findingsRemoved: null,
    rejected: { total: 0, reasons: {} }, summary: "Fine.", model: { provider: "test", model: "m" }, usage: { input: 10, output: 5 },
    toolCalls: { completed: 0, refused: 0 }, ...overrides,
  };
}

test("records are bounded and keep findings for the newest reviews only", async (t) => {
  const home = await temp(t);
  const many = record({ files: Array.from({ length: 900 }, (_, index) => ({ path: `dir/${"n".repeat(60)}-${index}.ts`, previousPath: null,
    kind: "modified", diffs: { staged: false, unstaged: false }, review: index % 3 ? "skipped" : "reviewed", reason: index % 3 ? "budget" : null })) });
  const bounded = boundRecord(many);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= RECORD_LIMITS.recordBytes);
  assert.ok(bounded.files.length <= RECORD_LIMITS.coverageEntries);
  assert.equal(bounded.files.length + bounded.filesOmitted, 900);
  assert.equal(bounded.findings.length, 1);

  const session = await createSession({ workspace: home, penguinHome: home, title: "Review" });
  await appendSessionEvent(session, { type: "user", role: "user", content: "Please review." });
  const ids = [];
  for (let index = 0; index < 12; index++) {
    const id = `rev_${String(index).padStart(24, "0")}`;
    ids.push(id);
    const { persistError } = await appendReviewRecord(session, record({ id }));
    assert.equal(persistError, null);
  }
  const reloaded = await loadSession({ id: session.id, penguinHome: home });
  const reviews = savedReviews(reloaded.events);
  assert.deepEqual(reviews.map(({ id }) => id), [...ids].reverse(), "newest first");
  assert.deepEqual(reviews.map(({ findings }) => findings.length), [...Array(10).fill(1), 0, 0]);
  assert.deepEqual(reviews.slice(-2).map(({ findingsRemoved }) => findingsRemoved), ["retention", "retention"]);
  assert.equal(reloaded.events.filter((event) => event.review).length, 12, "records stay in place");
  assert.equal(reloaded.messages.length, 1, "reviews are not chat messages");
  const disk = await readFile(session.filePath, "utf8");
  assert.ok(!disk.includes("REVIEWER") && !disk.includes("<changeset>"), "no prompt text is stored");

  // Editing an earlier message keeps the reviews.
  await editSessionMessage(reloaded, 0, "Please review again.");
  assert.equal(savedReviews((await loadSession({ id: session.id, penguinHome: home })).events).length, 12);

  // Records read back from disk are checked before use.
  assert.equal(isReviewRecord(record()), true);
  assert.equal(isReviewRecord(record({ findings: [{ ...check({}).finding, path: "/etc/passwd" }] })), false);
  assert.equal(isReviewRecord(record({ files: [{ path: "../x" }] })), false);
  assert.equal(isReviewRecord(record({ version: 2 })), false);
  assert.equal(savedReviews([{ type: "meta", review: { version: 1 }, timestamp: "" }]).length, 0);
});

test("a large chat stores reviews without findings and staleness compares both signatures", async (t) => {
  const home = await temp(t);
  const session = await createSession({ workspace: home, penguinHome: home, title: "Big" });
  for (let index = 0; index < 70; index++) {
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: `${index} ${"x".repeat(60 * 1024)}` });
  }
  assert.ok((await stat(session.filePath)).size > RECORD_LIMITS.sessionSoftLimitBytes);
  const { record: saved, persistError } = await appendReviewRecord(session, record());
  assert.equal(persistError, null);
  assert.deepEqual([saved.findings, saved.findingsRemoved], [[], "session_limit"]);
  assert.equal(savedReviews((await loadSession({ id: session.id, penguinHome: home })).events)[0].findingsRemoved, "session_limit");

  const same = { repository: true, fingerprint: FINGERPRINT, contentSignature: "c".repeat(64) };
  assert.deepEqual(staleness(record(), same), { stale: false, staleReason: null });
  assert.deepEqual(staleness(record(), { ...same, contentSignature: "d".repeat(64) }), { stale: true, staleReason: "content" });
  assert.deepEqual(staleness(record(), { ...same, fingerprint: "e".repeat(64) }), { stale: true, staleReason: "changeset" });
  assert.deepEqual(staleness(record(), { repository: false, fingerprint: null, contentSignature: null }), { stale: true, staleReason: "unavailable" });
  assert.deepEqual(staleness(record(), null), { stale: true, staleReason: "unavailable" });
});

test("reviewer outcomes cover timeouts, provider failures and stops", async (t) => {
  const { runReviewer } = await import("../../src/review/run.ts");
  const { createRuntimeSandbox } = await import("../../src/sandbox/manager.ts");
  const { ProviderHttpError } = await import("../../src/llm/errors.ts");
  const workspace = await temp(t);
  const sandbox = createRuntimeSandbox(undefined, workspace, join(workspace, ".state"), true);
  assert.equal(sandbox.getMode(), "read-only");
  const hang = { id: "fake", chat: (request) => new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(new Error("aborted")))) };
  const options = (provider, extra = {}) => ({
    workspace, provider, sandbox, reviewer: DEFAULT_REVIEWER, instructions: [], fingerprint: FINGERPRINT, files: [], targets, skipped,
    signal: new AbortController().signal, onFinding() {}, onRejected() {}, onActivity() {}, ...extra,
  });
  const timedOut = await runReviewer(options(hang, { timeoutMs: 50 }));
  assert.deepEqual([timedOut.status, timedOut.reason, timedOut.error], ["partial", "timeout", null]);

  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const stopped = await runReviewer(options(hang, { signal: stop.signal }));
  assert.deepEqual([stopped.status, stopped.reason], ["cancelled", "stopped"]);

  const failing = await runReviewer(options({ id: "fake", chat: async () => { throw new ProviderHttpError("fake", 500, "Server error"); } }));
  assert.deepEqual([failing.status, failing.reason, failing.error], ["failed", "provider_error", "The model provider failed during the review."]);
  const broken = await runReviewer(options({ id: "fake", chat: async () => { throw new Error("boom with /secret/path"); } }));
  assert.deepEqual([broken.status, broken.reason, broken.error], ["failed", "internal_error", "The review failed."]);

  const truncated = await runReviewer(options({ id: "fake", chat: async () => ({ content: finding(), toolCalls: [], finishReason: "length" }) }));
  assert.deepEqual([truncated.status, truncated.reason, truncated.findings.length], ["partial", "output_truncated", 1]);
  const silent = await runReviewer(options({ id: "fake", chat: async () => ({ content: "Looks fine to me.", toolCalls: [], finishReason: "stop" }) }));
  assert.deepEqual([silent.status, silent.reason], ["partial", "incomplete_output"]);
  const done = await runReviewer(options({ id: "fake", chat: async () => ({ content: "REVIEW_COMPLETE", toolCalls: [], finishReason: "stop" }) }));
  assert.deepEqual([done.status, done.reason, done.summary], ["completed", null, null]);
});

function finding() {
  return `FINDING ${JSON.stringify(base)}`;
}
