import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { performFileAction, startDesktop } from "../../dist/desktop/server.mjs";
import { gitChangeset, WORKBENCH_LIMITS } from "../../src/desktop/workbench.ts";

const gitEnv = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Penguin Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Penguin Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "core.fsmonitor=false", ...args],
  { cwd, env: gitEnv, encoding: "utf8" });
const commit = (cwd, message, date) => git(cwd, "-c", `user.name=Penguin Test`, "commit", "-q", "-m", message,
  ...(date ? ["--date", date] : []));

async function fixture(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "state");
  await mkdir(process.env.PENGUIN_HOME);
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}

async function desktop(t, workspace) {
  const started = await startDesktop({ cwd: workspace });
  t.after(() => { started.server.closeAllConnections(); started.server.close(); });
  const { origin, hash } = new URL(started.url);
  const raw = (path) => fetch(origin + path, { headers: { "X-Penguin-Token": hash.slice(1) } });
  const get = async (path, expected = 200) => {
    const response = await raw(path);
    const text = await response.text();
    assert.equal(response.status, expected, `${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  return { get, raw, started };
}

const noAbsolute = (root, value, label) => assert.ok(!JSON.stringify(value).includes(root), `${label} leaks no absolute path`);

test("changeset review pages every change with bounded per-file diffs", { timeout: 60_000 }, async (t) => {
  const root = await fixture(t, "penguin-changeset-");
  const workspace = join(root, "repo");
  await mkdir(workspace);
  for (const name of ["a.txt", "b.txt", "c.txt", "gone.txt", "big.txt"]) await writeFile(join(workspace, name), `${name}\n`);
  git(workspace, "init", "-q");
  git(workspace, "add", "-A");
  commit(workspace, "initial");
  await writeFile(join(workspace, "a.txt"), "a.txt\nunstaged\n");
  await writeFile(join(workspace, "b.txt"), "b.txt\nstaged\n");
  git(workspace, "add", "b.txt");
  await writeFile(join(workspace, "b.txt"), "b.txt\nstaged\nthen unstaged\n");
  await rm(join(workspace, "gone.txt"));
  await writeFile(join(workspace, "new.txt"), "brand new\n");
  await writeFile(join(workspace, "big.txt"), `${"x".repeat(100)}\n`.repeat(1000));
  await writeFile(join(workspace, ".env"), "SECRET=1\n");
  const { get } = await desktop(t, workspace);

  const first = await get("/api/git/changes?limit=2");
  assert.equal(first.repository, true);
  assert.equal(first.totalFiles, 5);
  assert.equal(first.offset, 0);
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.limits, { maxFiles: WORKBENCH_LIMITS.gitStatusMaxFiles, defaultPageSize: 20, maxPageSize: 50,
    maxPatchBytesPerFile: WORKBENCH_LIMITS.changesetMaxPatchBytes, maxPageBytes: WORKBENCH_LIMITS.changesetMaxPageBytes });
  assert.equal(first.files.length, 2);
  assert.equal(first.nextCursor, "2");
  const pages = [first];
  for (let cursor = first.nextCursor; cursor;) {
    const page = await get(`/api/git/changes?limit=2&cursor=${cursor}&fingerprint=${first.fingerprint}`);
    pages.push(page);
    cursor = page.nextCursor;
  }
  const files = pages.flatMap((page) => page.files);
  const byPath = Object.fromEntries(files.map((file) => [file.entry.path, file]));
  assert.deepEqual(Object.keys(byPath).sort(), ["a.txt", "b.txt", "big.txt", "gone.txt", "new.txt"]);
  assert.equal(byPath["a.txt"].staged, null);
  assert.match(byPath["a.txt"].unstaged.patch, /^\+unstaged$/m);
  assert.match(byPath["b.txt"].staged.patch, /^\+staged$/m);
  assert.doesNotMatch(byPath["b.txt"].staged.patch, /then unstaged/);
  assert.match(byPath["b.txt"].unstaged.patch, /^\+then unstaged$/m);
  assert.match(byPath["gone.txt"].unstaged.patch, /^deleted file mode/m);
  assert.equal(byPath["new.txt"].staged, null);
  assert.match(byPath["new.txt"].unstaged.patch, /^\+brand new$/m);
  const big = byPath["big.txt"].unstaged;
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.patch) <= WORKBENCH_LIMITS.changesetMaxPatchBytes);
  assert.equal(big.additions, null);
  noAbsolute(root, pages, "changeset");

  // The file list changed: continuing with the old fingerprint is refused.
  await writeFile(join(workspace, "c.txt"), "changed later\n");
  const stale = await get(`/api/git/changes?cursor=2&fingerprint=${first.fingerprint}`, 409);
  assert.equal(stale.code, "changeset_changed");
  assert.equal((await get("/api/git/changes")).totalFiles, 6);

  for (const [query, code] of [["limit=0", "invalid_parameter"], ["limit=51", "invalid_parameter"], ["cursor=abc", "invalid_parameter"],
    ["cursor=999", "invalid_parameter"], ["fingerprint=nothex", "invalid_parameter"]]) {
    assert.equal((await get(`/api/git/changes?${query}`, 400)).code, code, query);
  }
});

test("changeset pages load up to four files at once, keep the list order and report the first failing file",
  { timeout: 60_000, skip: process.platform === "win32" }, async (t) => {
    const root = await fixture(t, "penguin-changeset-parallel-");
    const workspace = join(root, "repo");
    await mkdir(workspace);
    git(workspace, "init", "-q");
    const names = Array.from({ length: 12 }, (_, index) => `f${String(index).padStart(2, "0")}.txt`);
    for (const name of names) await writeFile(join(workspace, name), `${name}\n`);
    // A git that logs when each diff starts and ends. Earlier files take longer; `broken` holds files whose diff fails.
    const log = join(root, "log");
    const broken = join(root, "broken");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "git"), `#!/bin/sh
for file; do :; done
case " $* " in *" diff "*) ;; *) exec '${real}' "$@";; esac
echo "start $file" >> '${log}'
case "$file" in f0[048]*) sleep 0.2;; *) sleep 0.05;; esac
if grep -qx "$file" '${broken}' 2>/dev/null; then code=128; case "$file" in f04*) echo "dubious ownership" >&2;; esac; else '${real}' "$@"; code=$?; fi
echo "end $file" >> '${log}'
exit $code
`, { mode: 0o755 });
    const { PATH, HOME } = process.env;
    process.env.HOME = root;
    process.env.PATH = `${join(root, "bin")}:${PATH}`;
    t.after(() => { process.env.PATH = PATH; process.env.HOME = HOME; });
    const page = (limit) => gitChangeset({ workspace, isDenied: () => false }, { cursor: null, limit, fingerprint: null });
    const finished = async () => {
      let running = 0;
      let most = 0;
      const started = [];
      for (const line of (await readFile(log, "utf8")).trim().split("\n")) {
        const [event, file] = line.split(" ");
        running += event === "start" ? 1 : -1;
        most = Math.max(most, running);
        if (event === "start") started.push(file);
      }
      await rm(log);
      return { running, most, started: started.sort() };
    };

    const first = await page("10");
    assert.deepEqual(first.files.map((file) => file.entry.path), names.slice(0, 10));
    for (const { entry, unstaged } of first.files) assert.match(unstaged.patch, new RegExp(`^\\+${entry.path}$`, "m"));
    assert.equal(first.nextCursor, "10");
    const loaded = await finished();
    assert.deepEqual([loaded.running, loaded.started], [0, names.slice(0, 10)]);
    assert.ok(loaded.most > 1 && loaded.most <= 4, `${loaded.most} diffs ran at once`);

    // f04 is slower than f05, yet it is the failure the one-by-one order would have met first.
    await writeFile(broken, "f04.txt\nf05.txt\n");
    await assert.rejects(page("10"), { code: "git_failed", message: /another user owns it/ });
    const failed = await finished();
    assert.equal(failed.running, 0, "no diff still runs once the request has failed");
    assert.ok(failed.started.length < 10, "a failure starts no further files");
    // A file after the page is not loaded, so it cannot fail the page.
    await writeFile(broken, "f10.txt\n");
    assert.equal((await page("10")).files.length, 10);
  });

test("changeset pages stop at the page byte budget and non-repositories are empty", { timeout: 60_000 }, async (t) => {
  const root = await fixture(t, "penguin-changeset-budget-");
  const workspace = join(root, "repo");
  await mkdir(workspace);
  git(workspace, "init", "-q");
  // 24 untracked files whose diffs are each just under the per-file cap.
  const line = `${"y".repeat(99)}\n`;
  for (let index = 0; index < 24; index++) await writeFile(join(workspace, `f${String(index).padStart(2, "0")}.txt`), line.repeat(600));
  const { get } = await desktop(t, workspace);
  const page = await get("/api/git/changes?limit=50");
  assert.ok(page.files.length >= 1 && page.files.length < 24, `page has ${page.files.length} files`);
  const bytes = page.files.reduce((total, file) => total + Buffer.byteLength(file.unstaged.patch), 0);
  assert.ok(bytes <= WORKBENCH_LIMITS.changesetMaxPageBytes);
  assert.equal(page.nextCursor, String(page.files.length));

  const plain = join(root, "plain");
  await mkdir(plain);
  const { get: getPlain } = await desktop(t, plain);
  const empty = await getPlain("/api/git/changes");
  assert.deepEqual([empty.repository, empty.files, empty.nextCursor, empty.fingerprint], [false, [], null, null]);
});

test("previews serve only sniffed images and PDFs with inert headers", { timeout: 30_000 }, async (t) => {
  const root = await fixture(t, "penguin-preview-");
  const workspace = join(root, "project");
  await mkdir(join(workspace, "img"), { recursive: true });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
  const pdf = Buffer.from("%PDF-1.4\n%\xe2\xe3\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");
  await Promise.all([
    writeFile(join(workspace, "img", "logo.png"), png),
    writeFile(join(workspace, "photo.JPG"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])),
    writeFile(join(workspace, "anim.gif"), Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")),
    writeFile(join(workspace, "doc.pdf"), pdf),
    writeFile(join(workspace, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    writeFile(join(workspace, "page.html"), "<script>alert(1)</script>"),
    writeFile(join(workspace, "fake.png"), "<html><script>alert(1)</script></html>"),
    writeFile(join(workspace, "fake.pdf"), "not a pdf"),
    writeFile(join(workspace, ".env.png"), png),
    writeFile(join(workspace, "huge.png"), Buffer.concat([png, Buffer.alloc(WORKBENCH_LIMITS.previewMaxBytes)])),
    writeFile(join(root, "outside.png"), png),
    writeFile(join(workspace, "notes.md"), "# Title\n<img src=x onerror=alert(1)>\n"),
  ]);
  await symlink(join(root, "outside.png"), join(workspace, "linked.png"));
  const { get, raw } = await desktop(t, workspace);

  const response = await raw("/api/workspace/preview?path=img/logo.png");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(response.headers.get("content-disposition"), "attachment");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-penguin-preview-kind"), "image");
  assert.ok(response.headers.get("x-penguin-project-id"));
  assert.ok(!Number.isNaN(Date.parse(response.headers.get("x-penguin-modified-at"))));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  assert.equal((await raw("/api/workspace/preview?path=photo.JPG")).headers.get("content-type"), "image/jpeg");
  assert.equal((await raw("/api/workspace/preview?path=anim.gif")).headers.get("content-type"), "image/gif");
  const pdfResponse = await raw("/api/workspace/preview?path=doc.pdf");
  assert.equal(pdfResponse.headers.get("content-type"), "application/pdf");
  assert.equal(pdfResponse.headers.get("x-penguin-preview-kind"), "pdf");

  for (const [path, status, code] of [
    ["icon.svg", 415, "unsupported_preview"],
    ["page.html", 415, "unsupported_preview"],
    ["notes.md", 415, "unsupported_preview"],
    ["fake.png", 415, "unsupported_preview"],
    ["fake.pdf", 415, "unsupported_preview"],
    [".env.png", 403, "denied"],
    ["linked.png", 403, "outside_workspace"],
    ["../outside.png", 403, "outside_workspace"],
    ["huge.png", 413, "file_too_large"],
    ["missing.png", 404, "not_found"],
    ["img", 415, "unsupported_preview"],
  ]) {
    const body = await get(`/api/workspace/preview?path=${encodeURIComponent(path)}`, status);
    assert.equal(body.code, code, path);
    noAbsolute(root, body, path);
  }
  // Markdown stays text for the renderer to sanitize and render.
  const markdown = await get("/api/workspace/file?path=notes.md");
  assert.equal(markdown.language, "markdown");
  assert.equal(markdown.content, "# Title\n<img src=x onerror=alert(1)>\n");
});

test("git log pages history with validated revisions, renames and deleted files", { timeout: 60_000 }, async (t) => {
  const root = await fixture(t, "penguin-log-");
  const workspace = join(root, "repo");
  await mkdir(workspace);
  git(workspace, "init", "-q");
  const { get } = await desktop(t, workspace);
  const unborn = await get("/api/git/log");
  assert.deepEqual([unborn.revision, unborn.commits, unborn.nextCursor], [null, [], null]);

  await writeFile(join(workspace, "a.txt"), "1\n");
  await writeFile(join(workspace, "c.txt"), "c\n");
  git(workspace, "add", "-A");
  commit(workspace, "first", "2026-01-01T10:00:00Z");
  await writeFile(join(workspace, "a.txt"), "1\n2\n");
  git(workspace, "add", "-A");
  commit(workspace, `second\n\n${"body ".repeat(2000)}`, "2026-01-02T10:00:00Z");
  git(workspace, "mv", "a.txt", "b.txt");
  commit(workspace, "rename", "2026-01-03T10:00:00Z");
  git(workspace, "rm", "-q", "c.txt");
  commit(workspace, "delete c", "2026-01-04T10:00:00Z");
  await writeFile(join(workspace, "untracked.txt"), "u\n");

  const all = await get("/api/git/log?limit=2");
  assert.match(all.revision, /^[0-9a-f]{40}$/);
  assert.deepEqual(all.commits.map(({ subject }) => subject), ["delete c", "rename"]);
  assert.equal(all.path, null);
  assert.deepEqual(all.limits, { defaultPageSize: 50, maxPageSize: 100, maxBodyBytes: 4096 });
  const head = all.commits[0];
  assert.equal(head.author.name, "Penguin Test");
  assert.equal(head.author.email, "test@example.invalid");
  assert.equal(head.author.date, "2026-01-04T10:00:00.000Z");
  assert.equal(head.parents.length, 1);
  assert.match(all.nextCursor, /^[0-9a-f]{40}\.2$/);
  // A new commit between pages does not shift the next page.
  await writeFile(join(workspace, "later.txt"), "later\n");
  git(workspace, "add", "later.txt");
  commit(workspace, "later");
  const rest = await get(`/api/git/log?limit=2&cursor=${all.nextCursor}`);
  assert.deepEqual(rest.commits.map(({ subject }) => subject), ["second", "first"]);
  assert.equal(rest.nextCursor, null);
  const second = rest.commits[0];
  assert.equal(second.bodyTruncated, true);
  assert.ok(Buffer.byteLength(second.body) <= 4096);

  const followed = await get("/api/git/log?path=b.txt");
  assert.equal(followed.path, "b.txt");
  assert.deepEqual(followed.commits.map(({ subject }) => subject), ["rename", "second", "first"]);
  const deleted = await get("/api/git/log?path=c.txt");
  assert.deepEqual(deleted.commits.map(({ subject }) => subject), ["delete c", "first"]);
  assert.deepEqual((await get("/api/git/log?path=untracked.txt")).commits, []);
  assert.deepEqual((await get("/api/git/log?revision=main~3")).commits.map(({ subject }) => subject), ["second", "first"]);

  for (const [query, status, code] of [
    ["revision=--output=/tmp/pwned", 400, "invalid_parameter"],
    ["revision=-p", 400, "invalid_parameter"],
    ["revision=HEAD..main", 400, "invalid_parameter"],
    ["revision=main@{1}", 400, "invalid_parameter"],
    ["revision=HEAD:a.txt", 400, "invalid_parameter"],
    ["revision=nope", 404, "unknown_revision"],
    ["cursor=deadbeef", 400, "invalid_parameter"],
    [`cursor=${"0".repeat(40)}.1`, 404, "unknown_revision"],
    ["limit=101", 400, "invalid_parameter"],
    ["path=../x", 403, "outside_workspace"],
    ["path=.env", 403, "denied"],
    ["path=.git/config", 403, "denied"],
  ]) {
    assert.equal((await get(`/api/git/log?${query}`, status)).code, code, query);
  }
  assert.ok(!(await import("node:fs")).existsSync("/tmp/pwned"));
});

test("git blame pages line authorship for tracked, uncommitted, deleted and binary files", { timeout: 60_000 }, async (t) => {
  const root = await fixture(t, "penguin-blame-");
  const workspace = join(root, "repo");
  await mkdir(join(workspace, "dir"), { recursive: true });
  git(workspace, "init", "-q");
  await writeFile(join(workspace, "file.txt"), "one\ntwo\nthree\n");
  await writeFile(join(workspace, "old.txt"), "old\n");
  await writeFile(join(workspace, "data.bin"), Buffer.from([1, 0, 2, 0]));
  await writeFile(join(workspace, "empty.txt"), "");
  git(workspace, "add", "-A");
  commit(workspace, "first", "2026-02-01T00:00:00Z");
  await writeFile(join(workspace, "file.txt"), "one\ntwo\nthree\nfour\nfive\n");
  git(workspace, "add", "-A");
  commit(workspace, "second", "2026-02-02T00:00:00Z");
  git(workspace, "rm", "-q", "old.txt");
  commit(workspace, "remove old");
  await writeFile(join(workspace, "file.txt"), "one\nTWO\nthree\nfour\nfive\n");
  await writeFile(join(workspace, "new.txt"), "new\n");
  const { get } = await desktop(t, workspace);

  const page = await get("/api/git/blame?path=file.txt&lineCount=2");
  assert.equal(page.revision, null);
  assert.deepEqual(page.lines.map(({ line, content, uncommitted }) => [line, content, uncommitted]),
    [[1, "one", false], [2, "TWO", true]]);
  assert.equal(page.nextStartLine, 3);
  assert.equal(page.lines[0].originalPath, "file.txt");
  const firstCommit = page.commits[page.lines[0].oid];
  assert.equal(firstCommit.summary, "first");
  assert.equal(firstCommit.author.date, "2026-02-01T00:00:00.000Z");
  assert.equal(firstCommit.author.email, "test@example.invalid");
  assert.equal(firstCommit.boundary, true);
  assert.deepEqual(page.limits, { defaultLineCount: 500, maxLineCount: 2000, maxFileBytes: WORKBENCH_LIMITS.blameMaxFileBytes });
  const rest = await get("/api/git/blame?path=file.txt&startLine=3");
  assert.deepEqual(rest.lines.map(({ line }) => line), [3, 4, 5]);
  assert.equal(rest.nextStartLine, null);
  assert.equal(rest.commits[rest.lines[2].oid].summary, "second");
  assert.equal(Object.keys(rest.commits).length, 2);

  const atRevision = await get("/api/git/blame?path=file.txt&revision=HEAD~2");
  assert.match(atRevision.revision, /^[0-9a-f]{40}$/);
  assert.deepEqual(atRevision.lines.map(({ content }) => content), ["one", "two", "three"]);
  const deleted = await get("/api/git/blame?path=old.txt&revision=HEAD~1");
  assert.deepEqual(deleted.lines.map(({ content }) => content), ["old"]);
  noAbsolute(root, [page, rest, atRevision, deleted], "blame");

  for (const [query, status, code] of [
    ["path=file.txt&startLine=9", 400, "invalid_parameter"],
    ["path=new.txt", 409, "untracked_file"],
    ["path=old.txt", 404, "not_found"],
    ["path=old.txt&revision=HEAD", 404, "not_found"],
    ["path=data.bin", 415, "binary_file"],
    ["path=dir", 400, "not_a_file"],
    ["path=file.txt&revision=--porcelain", 400, "invalid_parameter"],
    ["path=file.txt&lineCount=2001", 400, "invalid_parameter"],
    ["path=../file.txt", 403, "outside_workspace"],
    ["", 400, "invalid_path"],
  ]) {
    const body = await get(`/api/git/blame?${query}`, status);
    assert.equal(body.code, code, query);
  }
  const short = await get("/api/git/blame?path=file.txt&startLine=9", 400);
  assert.deepEqual(short.details, { parameter: "startLine", lineCount: 5 });
  // An empty file is an empty page, not an error; only a later start line is.
  const empty = await get("/api/git/blame?path=empty.txt");
  assert.deepEqual([empty.lines, empty.commits, empty.nextStartLine], [[], {}, null]);
  assert.deepEqual((await get("/api/git/blame?path=empty.txt&startLine=2", 400)).details, { parameter: "startLine", lineCount: 0 });
});

test("reveal and open resolve only validated files in the active project", { timeout: 30_000 }, async (t) => {
  const root = await fixture(t, "penguin-file-actions-");
  const workspace = join(root, "project");
  await mkdir(join(workspace, "src"), { recursive: true });
  await Promise.all([
    writeFile(join(workspace, "README.md"), "# hi\n"),
    writeFile(join(workspace, "script.sh"), "echo hi\n"),
    writeFile(join(workspace, "launcher.desktop"), "[Desktop Entry]\n"),
    writeFile(join(workspace, "tool"), "#!/bin/sh\n"),
    writeFile(join(workspace, ".env"), "X=1\n"),
    writeFile(join(root, "outside.txt"), "x"),
  ]);
  await chmod(join(workspace, "tool"), 0o755);
  await symlink(join(root, "outside.txt"), join(workspace, "out-link.txt"));
  await symlink(join(workspace, "README.md"), join(workspace, "in-link.md"));
  const { get, started } = await desktop(t, workspace);
  const { projectId } = await get("/api/workspace/tree");
  const resolve = started.workbench.resolveFileAction;

  const readme = await resolve("open", { projectId, path: "README.md" });
  assert.deepEqual([readme.absolute, readme.type, readme.path], [join(workspace, "README.md"), "file", "README.md"]);
  assert.equal((await resolve("reveal", { projectId, path: "src" })).type, "directory");
  assert.equal((await resolve("open", { projectId, path: "in-link.md" })).absolute, join(workspace, "README.md"));
  for (const [action, request, code] of [
    ["open", { projectId, path: "script.sh" }, "unsafe_to_open"],
    ["open", { projectId, path: "launcher.desktop" }, "unsafe_to_open"],
    ["open", { projectId, path: "tool" }, "unsafe_to_open"],
    ["open", { projectId, path: "src" }, "not_a_file"],
    ["reveal", { projectId, path: ".env" }, "denied"],
    ["reveal", { projectId, path: "out-link.txt" }, "outside_workspace"],
    ["reveal", { projectId, path: "../outside.txt" }, "outside_workspace"],
    ["reveal", { projectId, path: join(root, "outside.txt") }, "invalid_path"],
    ["reveal", { projectId, path: ".git/config" }, "denied"],
    ["reveal", { projectId: "other-project", path: "README.md" }, "not_active_project"],
    ["reveal", { projectId: "../x", path: "README.md" }, "invalid_parameter"],
    ["reveal", { projectId }, "invalid_path"],
  ]) {
    await assert.rejects(resolve(action, request), (error) => error.code === code, `${action} ${JSON.stringify(request)}`);
  }
  // The reveal of a script is fine; only opening it is refused.
  assert.equal((await resolve("reveal", { projectId, path: "script.sh" })).type, "file");

  // The IPC handler logic: shell is called only with validated real paths.
  const calls = [];
  const host = (openResult = "") => ({
    resolve: (action, request) => resolve(action, request),
    reveal: (absolute) => { calls.push(["reveal", absolute]); },
    open: async (absolute) => { calls.push(["open", absolute]); return openResult; },
  });
  assert.deepEqual(await performFileAction(host(), "open", { projectId, path: "README.md" }), { ok: true });
  assert.deepEqual(await performFileAction(host(), "reveal", { projectId, path: "src" }), { ok: true });
  assert.deepEqual(calls, [["open", join(workspace, "README.md")], ["reveal", join(workspace, "src")]]);
  const refused = await performFileAction(host(), "open", { projectId, path: "script.sh" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "unsafe_to_open");
  assert.deepEqual(await performFileAction(host(), "delete", { projectId, path: "README.md" }),
    { ok: false, code: "invalid_parameter", error: "Unknown file action." });
  assert.deepEqual(await performFileAction(host(), "open", "README.md"),
    { ok: false, code: "invalid_parameter", error: "Expected a JSON object." });
  const failed = await performFileAction(host("No application"), "open", { projectId, path: "README.md" });
  assert.deepEqual(failed, { ok: false, code: "action_failed", error: "No application could open this file." });
  const outside = await performFileAction(host(), "reveal", { projectId, path: "out-link.txt" });
  assert.equal(outside.code, "outside_workspace");
  noAbsolute(root, [refused, outside], "file action errors");
  assert.equal(calls.length, 3, "no shell call for refused requests");
});

test("automatic Git reads ignore helper programs including attribute filters and textconv", async t => {
  const root = await fixture(t, "penguin-inert-git-");
  const workspace = join(root, "repo");
  await mkdir(workspace);
  git(workspace, "init", "-q");
  await writeFile(join(workspace, "file.txt"), "first\n");
  await writeFile(join(workspace, ".gitattributes"), "*.txt filter=fixture diff=fixture\n");
  git(workspace, "add", "-A");
  commit(workspace, "initial");
  await writeFile(join(workspace, "file.txt"), "second\n");
  const helper = join(root, "helper");
  const marker = join(root, "was-run");
  await writeFile(helper, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`, { mode: 0o700 });
  for (const key of ["core.fsmonitor", "diff.external", "diff.fixture.command", "diff.fixture.textconv",
    "filter.fixture.clean", "filter.fixture.process", "filter.fixture.smudge", "gpg.program"]) {
    git(workspace, "config", key, helper);
  }
  git(workspace, "config", "log.showSignature", "true");
  const { get } = await desktop(t, workspace);
  assert.ok((await get("/api/git/status")).files.some(file => file.path === "file.txt"));
  assert.match((await get("/api/git/diff?path=file.txt")).patch, /\+second/);
  assert.equal((await get("/api/git/changes")).totalFiles, 1);
  assert.equal((await get("/api/git/log?path=file.txt")).commits.length, 1);
  assert.equal((await get("/api/git/blame?path=file.txt")).lines[0].content, "second");
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});
