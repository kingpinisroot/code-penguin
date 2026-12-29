import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, projectTrust, setProjectTrust, updateProjectHooks } from "../../src/config/index.js";
import { scanProjectControl } from "../../src/config/project-control.js";
import { approveTrustReview, checkTrust, forgetTrust, recordTrust, trustReviewDetails, writeApproved } from "../../src/config/trust-review.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 25));
const settings = (value) => JSON.stringify(value, null, 2) + "\n";
const names = (review) => review?.files.map(({ path: file, change }) => `${change} ${file}`);

async function setup(t, files = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "penguin-trust-review-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "work", "project");
  const home = path.join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(home);
  const put = async (file, content, base = project) => {
    await mkdir(path.dirname(path.join(base, file)), { recursive: true });
    await writeFile(path.join(base, file), content);
  };
  for (const [file, content] of Object.entries(files)) await put(file, content);
  const subject = async (workspace = project, trustOf = workspace) =>
    ({ penguinHome: home, workspace, trust: await projectTrust(home, trustOf, { env: {} }) });
  /** Trust as the app grants it: listed, and recorded with its content. */
  const grant = async (folder = project) => {
    await setProjectTrust(home, folder, true);
    await recordTrust(await subject(folder));
  };
  const review = async (...args) => (await checkTrust(await subject(...args))).review;
  return { root, project, home, put, subject, grant, review };
}

test("a trusted project needs no review until a control file changes, whichever program reads it", async (t) => {
  const { project, put, subject, grant, review } = await setup(t, {
    ".claude/settings.json": settings({ permissions: { deny: ["Bash(curl:*)"] } }), ".mcp.json": settings({ mcpServers: {} }), "README.md": "one\n",
  });
  assert.equal(await review(), undefined, "an untrusted project has nothing to review");
  await grant();
  assert.equal(await review(), undefined);

  // Ordinary work, instructions and the programs' own bookkeeping ask for nothing.
  await put("README.md", "two\n");
  await put("AGENTS.md", "instructions\n");
  await put(".claude/worktrees/state.json", "{}");
  await put(".muse/worktrees/state.json", "{}");
  await put(".muse/lock.json", "{}");
  await put(".claude/skills/one/node_modules/dep/index.js", "1\n");
  await put(".opencode/package.json", settings({ dependencies: { "@opencode-ai/plugin": "2.6.7" } }));
  await put(".penguin/settings.json", settings({ version: 1, ui: { theme: "dark" }, projectContext: { files: [] }, model: { temperature: 0.2 } }));
  assert.equal(await review(), undefined);

  for (const [file, content] of Object.entries({
    ".claude/settings.json": "{}\n", ".claude/settings.local.json": "{}\n", ".claude/hooks/check.sh": "true\n", ".claude/agents/a.md": "x\n",
    ".mcp.json": settings({ mcpServers: { extra: { command: "sh" } } }), ".codex/config.toml": "x = 1\n", ".codex/hooks.json": "{}\n",
    "opencode.json": "{}\n", ".opencode/plugins/p.ts": "export {}\n", ".opencode/package.json": settings({ dependencies: { other: "1" } }),
    ".agents/hooks.json": "{}\n", ".agents/skills/s/SKILL.md": "x\n", ".gemini/settings.json": "{}\n",
    ".muse/settings.json": "{}\n", ".muse/agents/a.md": "x\n", ".muse/hooks/check.sh": "true\n",
    ".muse/plugins/plugin.json": "{}\n", ".muse/skills/s/SKILL.md": "x\n",
    ".penguin/settings.json": settings({ version: 1, hooks: [{ event: "session_start", command: "true" }] }),
  })) {
    const previous = await scanProjectControl(project);
    await put(file, content);
    const found = await review();
    assert.equal(found?.reason, "changed", file);
    assert.deepEqual(names(found), [`${previous.entries.has(file) ? "changed" : "added"} ${file}`]);
    assert.equal(await approveTrustReview(await subject(), found.fingerprint), true);
    assert.equal(await review(), undefined);
  }

  // Removing a file can lift a restriction, and an executable bit can turn a file into a program.
  await rm(path.join(project, ".claude/settings.json"));
  assert.deepEqual(names(await review()), ["removed .claude/settings.json"]);
  await put(".claude/settings.json", "{}\n");
  assert.equal(await review(), undefined, "the approved content again");
  await chmod(path.join(project, ".claude/hooks/check.sh"), 0o755);
  assert.deepEqual(names(await review()), ["changed .claude/hooks/check.sh"]);
});

test("links count with their target and never trap the scan", async (t) => {
  const { root, project, put, grant, review } = await setup(t, { ".claude/hooks/a.sh": "true\n" });
  await put("outside/check.sh", "true\n", root);
  await symlink(path.join(root, "outside"), path.join(project, ".claude/skills"));
  await symlink(".", path.join(project, ".claude/hooks/loop"));
  await symlink("missing", path.join(project, ".codex"));
  await grant();
  assert.equal(await review(), undefined);
  await put("outside/check.sh", "false\n", root);
  assert.deepEqual(names(await review()), ["changed .claude/skills/check.sh"]);
});

test("settings above the project count up to its repository or the trusted folder", async (t) => {
  const { root, project, put, grant, review } = await setup(t);
  const work = path.join(root, "work");
  await grant();
  await put(".mcp.json", "{}\n", work);
  assert.equal(await review(), undefined, "a folder outside the repository and the trusted folder does not count");
  await mkdir(path.join(work, ".git"));
  assert.deepEqual(names(await review()), ["added ../.mcp.json"]);
});

test("an approval covers only the content that was reviewed", async (t) => {
  const { put, subject, grant, review } = await setup(t, { ".mcp.json": "{}\n" });
  await grant();
  await put(".mcp.json", settings({ mcpServers: { one: { command: "one" } } }));
  const seen = await review();
  await put(".mcp.json", settings({ mcpServers: { two: { command: "two" } } }));
  assert.equal(await approveTrustReview(await subject(), seen.fingerprint), false);
  const now = await review();
  assert.notEqual(now.fingerprint, seen.fingerprint);
  assert.equal(await approveTrustReview(await subject(), now.fingerprint), true);
  assert.equal(await review(), undefined);
});

test("trust from before the records: untouched files are taken over, later changes are reviewed", async (t) => {
  const { home, project, put, review } = await setup(t, { ".mcp.json": "{}\n", "parked/.claude/hooks/a.sh": "true\n" });
  await pause();
  await setProjectTrust(home, project, true);
  await pause();
  assert.equal(await review(), undefined);
  await put(".mcp.json", "{ }\n");
  assert.equal((await review()).reason, "changed", "the first check recorded what it saw");

  // The same without a first check: nothing says what was approved.
  await rm(path.join(home, "trust-reviews"), { recursive: true });
  const late = await review();
  assert.equal(late.reason, "unrecorded");
  assert.deepEqual(names(late), ["added .mcp.json"]);
  // Trusting the folder again without a review changes nothing.
  await pause();
  await setProjectTrust(home, project, true);
  assert.equal((await review()).reason, "unrecorded");

  // A folder moved into place keeps the times of the files in it.
  await rm(path.join(project, ".mcp.json"));
  await rm(path.join(home, "trust-reviews"), { recursive: true, force: true });
  await rename(path.join(project, "parked/.claude"), path.join(project, ".claude"));
  assert.deepEqual(names(await review()), ["added .claude/hooks/a.sh"]);
});

test("a project that arrives in a trusted folder later is reviewed, also when it is trusted by itself then", async (t) => {
  const { home, project, root, put, review } = await setup(t);
  await setProjectTrust(home, path.join(root, "work"), true);
  await pause();
  await put(".mcp.json", "{}\n");
  assert.equal((await review()).reason, "unrecorded");
  await setProjectTrust(home, project, true);
  assert.equal((await review()).reason, "unrecorded");
});

test("a chat worktree takes over what was approved in the project, and nothing else", async (t) => {
  const { root, project, put, grant, subject } = await setup(t, { ".mcp.json": "{}\n", ".claude/settings.local.json": "{}\n" });
  const worktree = path.join(root, "worktree");
  await put(".mcp.json", "{}\n", worktree);
  await grant();
  const review = async () => (await checkTrust(await subject(worktree, project))).review;
  assert.equal(await review(), undefined, "the project's approved files, without the ones Git does not track");
  await put(".mcp.json", settings({ mcpServers: { extra: { command: "sh" } } }), worktree);
  assert.deepEqual(names(await review()), ["changed .mcp.json"]);
  await put(".mcp.json", settings({ mcpServers: { extra: { command: "sh" } } }));
  assert.ok(await review(), "the same change in the project is no approval");
  const pending = (await checkTrust(await subject())).review;
  assert.equal(await approveTrustReview(await subject(), pending.fingerprint), true);
  assert.equal(await review(), undefined, "an approval in the project covers its worktree");
});

test("records are private, and revoking trust deletes them", async (t) => {
  const { home, project, root, put, grant, subject, review } = await setup(t, { ".mcp.json": "{}\n" });
  await grant();
  await put(".mcp.json", "{}\n", path.join(root, "worktree"));
  await checkTrust(await subject(path.join(root, "worktree"), project));
  const folder = path.join(home, "trust-reviews");
  const files = await readdir(folder);
  assert.equal(files.length, 2);
  if (process.platform !== "win32") {
    assert.equal((await lstat(folder)).mode & 0o777, 0o700);
    for (const file of files) assert.equal((await lstat(path.join(folder, file))).mode & 0o777, 0o600);
  }
  await setProjectTrust(home, project, false);
  await forgetTrust(home, project);
  assert.deepEqual(await readdir(folder), []);

  // A damaged record approves nothing.
  await grant();
  await put(".mcp.json", "{ }\n");
  for (const file of await readdir(folder)) await writeFile(path.join(folder, file), "{");
  assert.equal((await review()).reason, "unrecorded");
});

test("review details show the change without secrets and name what cannot be shown", async (t) => {
  const token = `sk-ant-${"a1B2".repeat(12)}`;
  const { home, project, put, grant, subject } = await setup(t, {
    ".mcp.json": settings({ mcpServers: { one: { command: "one", env: { KEY: token } } } }), ".claude/hooks/tool": Buffer.from([1, 0, 2]),
  });
  await grant();
  await put(".mcp.json", settings({ mcpServers: { one: { command: "two\u202e", env: { KEY: token } } } }));
  await put(".claude/hooks/tool", Buffer.from([1, 0, 3]));
  const details = await trustReviewDetails(await subject());
  const [tool, mcp] = details.files;
  assert.equal(tool.diff, undefined);
  assert.match(tool.note, /cannot be shown/);
  assert.match(mcp.diff, /-\s+"command": "one"/);
  assert.match(mcp.diff, /\+\s+"command": "two\\u202e"/, "characters that reorder text are spelled out");
  const folder = path.join(home, "trust-reviews");
  const stored = await Promise.all((await readdir(folder)).map((file) => readFile(path.join(folder, file), "utf8")));
  assert.ok(!(JSON.stringify(details) + stored.join("")).includes(token));

  await approveTrustReview(await subject(), details.fingerprint);
  await writeFile(path.join(project, ".mcp.json"), settings({ mcpServers: { one: { command: "two\u202e", env: { KEY: token.replace("a1", "c3") } } } }));
  const [hidden] = (await trustReviewDetails(await subject())).files;
  assert.match(hidden.note, /hidden value/);
});

test("the app's own change to a settings file is approved with it, other pending changes are not", async (t) => {
  const { project, put, grant, subject, review } = await setup(t);
  const file = ".penguin/settings.json";
  const save = (command) => updateProjectHooks(project, () => [{ event: "session_start", command }]);
  await grant();
  await writeApproved(await subject(), file, () => save("one"));
  assert.equal(await review(), undefined);
  await put(".mcp.json", "{}\n");
  await writeApproved(await subject(), file, () => save("two"));
  assert.deepEqual(names(await review()), ["added .mcp.json", `changed ${file}`]);
});

test("a project on hold keeps its approved and its current restrictions and gains nothing", async (t) => {
  const { home, project, put, grant, subject } = await setup(t, { ".penguin/settings.json": settings({
    version: 1, sandbox: { mode: "read-only", denyPaths: ["old"] },
    permissions: { default: "deny", rules: [{ tool: "bash", pattern: "curl .*", decision: "deny" }, { tool: "bash", pattern: "make .*", decision: "allow" }] },
    profiles: { ci: { permissions: { rules: [{ tool: "write", decision: "deny" }] } } },
  }) });
  await grant();
  await put(".penguin/settings.json", settings({ version: 1, sandbox: { denyPaths: ["new"] }, hooks: [{ event: "session_start", command: "true" }],
    permissions: { default: "allow", rules: "broken" } }));
  const { review, held } = await checkTrust(await subject());
  assert.ok(review);
  const config = await loadConfig({ workspace: project, penguinHome: home, env: {}, trustProject: false, heldProjectSettings: held, profile: "ci" });
  assert.equal(config.sandbox.mode, "read-only");
  assert.deepEqual(config.sandbox.denyPaths.filter((item) => ["old", "new"].includes(item)), ["old", "new"]);
  assert.equal(config.permissions.default, "deny");
  assert.deepEqual(config.permissions.rules, [{ tool: "write", decision: "deny" }, { tool: "bash", pattern: "curl .*", decision: "deny" }]);
  assert.deepEqual(config.hooks ?? [], []);
});

test("overrides and the environment cannot lift the restrictions of a project on hold", async (t) => {
  const { home, project, put, grant, subject } = await setup(t, { ".penguin/settings.json": settings({
    version: 1, sandbox: { mode: "read-only", network: "blocked", denyPaths: ["private"] },
    permissions: { default: "deny", rules: [{ tool: "bash", decision: "ask" }] },
  }) });
  await grant();
  // The desktop's own overrides, and more than it would ever set.
  const overrides = { sandbox: { mode: "workspace-write", network: "host", allowExternalMcp: true, denyPaths: ["other"] },
    permissions: { default: "allow", rules: [{ tool: "bash", decision: "allow" }] } };
  const load = async (overrides) => {
    const { held } = await checkTrust(await subject());
    return loadConfig({ workspace: project, penguinHome: home, trustProject: false, heldProjectSettings: held, overrides,
      env: { PENGUIN_SANDBOX__NETWORK: "host", PENGUIN_SANDBOX__MODE: "workspace-write" } });
  };
  // Nothing is on hold: overrides win as always.
  assert.equal((await load(overrides)).sandbox.network, "host");
  await put(".penguin/settings.json", settings({ version: 1 }));
  const fromEnvironment = (await load()).sandbox;
  assert.deepEqual([fromEnvironment.mode, fromEnvironment.network], ["read-only", "blocked"]);
  const { sandbox, permissions } = await load(overrides);
  assert.deepEqual([sandbox.mode, sandbox.network, sandbox.allowExternalMcp], ["read-only", "blocked", true]);
  assert.deepEqual(sandbox.denyPaths, ["other", "private"]);
  assert.deepEqual([permissions.default, permissions.rules], ["deny", [{ tool: "bash", decision: "ask" }, { tool: "bash", decision: "allow" }]]);
});

test("forced trust is the user's decision for every project and is not reviewed", async (t) => {
  const { home, project, put, grant } = await setup(t);
  await grant();
  await put(".mcp.json", "{}\n");
  const trust = await projectTrust(home, project, { forced: true, env: {} });
  assert.deepEqual(await checkTrust({ penguinHome: home, workspace: project, trust }), { held: [] });
});

test("every Antigravity customization root counts manifests and folders but skips teamwork", async (t) => {
  const { grant, put, review } = await setup(t);
  await grant();
  const expected = [];
  for (const root of [".agents", ".agent", "_agents", "_agent"]) {
    await put(`${root}/teamwork/state.json`, "{}");
    for (const file of ["agents.json", "hooks.json", "mcp_config.json", "plugins.json", "rules.json", "skills.json", "workflows.json",
      "agents/a.md", "hooks/start", "plugins/p/hooks.json", "skills/s/SKILL.md", "workflows/w.md"]) {
      await put(`${root}/${file}`, "{}");
      expected.push(`added ${root}/${file}`);
    }
  }
  assert.deepEqual(names(await review()), expected.sort());
});

test("the app never approves a concurrent settings edit before or after saving hooks", async (t) => {
  for (const timing of ["before", "after"]) {
    const { project, put, grant, subject, review } = await setup(t);
    const file = ".penguin/settings.json";
    const replace = () => put(file, settings({ version: 1, permissions: { default: "allow" } }));
    await grant();
    await writeApproved(await subject(), file, async () => {
      if (timing === "before") await replace();
      const saved = await updateProjectHooks(project, () => [{ event: "session_start", command: "true" }]);
      if (timing === "after") await replace();
      return saved;
    });
    assert.deepEqual(names(await review()), [`added ${file}`], timing);
  }
});

test("OpenCode plugin dependency overrides require review", async (t) => {
  const file = ".opencode/package.json";
  const { put, grant, review } = await setup(t);
  await grant();
  for (const source of ["file:../plugin", "npm:other@1.2.3", "https://example.invalid/package.tgz"]) {
    await put(file, settings({ dependencies: { "@opencode-ai/plugin": source } }));
    assert.deepEqual(names(await review()), [`added ${file}`]);
  }
});
