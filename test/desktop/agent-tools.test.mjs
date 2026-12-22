import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { desktopTools, externalDesktopTools, externalShellTools } from "../../src/desktop/agent-tools.ts";
import { ArtifactStore } from "../../src/desktop/artifacts.ts";
import { MemoryDraftStore } from "../../src/desktop/memory-drafts.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-desktop-tools-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project");
  const home = join(root, "home");
  await Promise.all([mkdir(workspace), mkdir(home)]);
  const artifacts = [];
  const drafts = [];
  const binding = {
    runId: "run-1",
    projectId: "project-1",
    memoryWorkspace: workspace,
    sessionId: () => "session-1",
    artifacts: new ArtifactStore(home),
    drafts: new MemoryDraftStore(home),
    scrub: (text) => text.replaceAll("RUN-SECRET", "[run-secret]"),
    onArtifact: (action, artifact, toolCallId) => artifacts.push({ action, artifact, toolCallId }),
    onDraft: (draft, duplicate, toolCallId) => drafts.push({ draft, duplicate, toolCallId }),
  };
  const context = (callId) => ({ signal: new AbortController().signal, callId });
  return { root, workspace, home, binding, artifacts, drafts, context };
}

test("desktop tools redact secrets, bound proposals per run and never expose acceptance to the agent", async (t) => {
  const { workspace, binding, artifacts, drafts, context } = await fixture(t);
  const tools = desktopTools(binding);
  assert.deepEqual(tools.specs.map(({ name }) => name), ["artifactWrite", "proposeMemory"]);
  assert.ok(!tools.specs.some(({ name }) => /accept|dismiss|list/i.test(name)));

  const note = { title: "RUN-SECRET note sk-titlesecret1234567890", content: "Use RUN-SECRET and sk-draftsecret1234567890.",
    reason: "Because RUN-SECRET and Bearer reason-secret-token came up twice." };
  const first = await tools.execute("proposeMemory", note, context("m1"));
  assert.equal(first.status, "pending");
  assert.equal(first.duplicate, false);
  assert.equal(drafts.length, 1);
  const stored = drafts[0].draft;
  assert.equal(drafts[0].toolCallId, "m1");
  assert.deepEqual(stored.origin, { sessionId: "session-1", runId: "run-1" });
  for (const field of ["title", "content", "reason"]) {
    assert.doesNotMatch(stored[field], /RUN-SECRET|sk-draftsecret|sk-titlesecret|reason-secret/, field);
  }
  assert.match(stored.title, /\[run-secret\]/);
  assert.equal(await stat(join(workspace, ".penguin")).catch(() => null), null, "a proposal writes no memory note");

  // A duplicate does not consume one of the five proposals per run.
  const duplicate = await tools.execute("proposeMemory", note, context("m2"));
  assert.equal(duplicate.duplicate, true);
  for (let index = 1; index <= 4; index++) {
    await tools.execute("proposeMemory", { title: `Fact ${index}`, content: `Fact ${index}.`, reason: "Durable." }, context(`m${index + 2}`));
  }
  await assert.rejects(tools.execute("proposeMemory", { title: "One more", content: "Too many.", reason: "Durable." }, context("m7")),
    /run_draft_limit/);
  assert.equal((await binding.drafts.list("project-1")).length, 5);

  const content = "RUN-SECRET plus sk-artifactsecret1234567890";
  const written = await tools.execute("artifactWrite", { title: "Plan", content }, context("a1"));
  assert.deepEqual([written.action, written.revision, written.title], ["created", 1, "Plan"]);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].toolCallId, "a1");
  const read = await binding.artifacts.read("session-1", written.artifactId);
  assert.doesNotMatch(read.content, /RUN-SECRET|sk-artifactsecret/);
  assert.deepEqual(read.origin, { kind: "agent", runId: "run-1", toolCallId: "a1" });
  // Repeating the same request returns the existing artifact unchanged.
  const repeated = await tools.execute("artifactWrite", { title: "Plan", content }, context("a2"));
  assert.deepEqual([repeated.artifactId, repeated.action], [written.artifactId, "unchanged"]);
  assert.equal(artifacts.length, 1);
});

test("external runtime tools honour permission rules and withhold denied or approval-gated tools", async (t) => {
  const { binding, artifacts, context } = await fixture(t);
  const signal = new AbortController().signal;

  // Default: both tools are allowed without an approval prompt.
  const open = externalDesktopTools(binding, new PermissionEngine([], "ask"), signal);
  assert.deepEqual(open.specs.map(({ name }) => name), ["artifactWrite", "proposeMemory"]);
  const created = await open.call("artifactWrite", { title: "Report", content: "RUN-SECRET report" }, "c1");
  assert.equal(created.action, "created");
  assert.match(artifacts[0].artifact.content, /\[run-secret\]/);
  assert.equal(artifacts[0].toolCallId, "c1");
  const proposed = await open.call("proposeMemory", { title: "Fact", content: "RUN-SECRET fact", reason: "Useful" }, "c2");
  assert.equal(proposed.status, "pending");
  assert.doesNotMatch(JSON.stringify(await binding.drafts.list("project-1")), /RUN-SECRET/);

  // An explicit deny withholds only that tool; an explicit ask also withholds it because there is no prompt.
  const denied = externalDesktopTools(binding, new PermissionEngine([{ tool: "artifactWrite", decision: "deny" }], "ask"), signal);
  assert.deepEqual(denied.specs.map(({ name }) => name), ["proposeMemory"]);
  await assert.rejects(denied.call("artifactWrite", { title: "No", content: "No" }), /permission rule does not allow/);
  await assert.rejects(denied.call("bash", {}, "c3"), /permission rule does not allow/);

  const asked = externalDesktopTools(binding, new PermissionEngine([{ tool: "proposeMemory", decision: "ask" }], "ask"), signal);
  assert.deepEqual(asked.specs.map(({ name }) => name), ["artifactWrite"]);
  await assert.rejects(asked.call("proposeMemory", { title: "No", content: "No", reason: "No" }), /permission rule does not allow/);

  const controller = new AbortController();
  const stopped = externalDesktopTools(binding, new PermissionEngine([], "ask"), controller.signal);
  controller.abort();
  await assert.rejects(stopped.call("artifactWrite", { title: "Stopped", content: "No" }), /Run stopped/);

  // A binding scrub runs before the generic secret redaction.
  assert.equal((await binding.artifacts.list("session-1")).length, 1);
  assert.equal((await binding.drafts.list("project-1")).length, 1);
  assert.equal(typeof context, "function");
});

test("external conversation search requires a scope and never bypasses ask or deny", async t => {
  const { binding } = await fixture(t);
  const signal = new AbortController().signal;
  const scoped = { ...binding, conversations: () => { throw new Error("scope reached"); } };
  const allowed = externalDesktopTools(scoped, new PermissionEngine([], "ask"), signal);
  assert.ok(allowed.specs.some(spec => spec.name === "conversationSearch"));
  await assert.rejects(allowed.call("conversationSearch", { query: "test" }), /scope reached/);
  for (const decision of ["deny", "ask"]) {
    const tools = externalDesktopTools(scoped, new PermissionEngine([{ tool: "conversationSearch", decision }], "ask"), signal);
    assert.ok(!tools.specs.some(spec => spec.name === "conversationSearch"));
    await assert.rejects(tools.call("conversationSearch", { query: "test" }), /permission rule/);
  }
});

test("external shell runs in Penguin's sandbox, hides other folders and keeps the command rules", async (t) => {
  const { root, workspace, binding } = await fixture(t);
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (probe.status !== "available") return t.skip(`Bubblewrap unavailable: ${probe.detail}`);
  await mkdir(join(root, "neighbour"));
  await writeFile(join(root, "neighbour", "solution.txt"), "NEIGHBOUR-SECRET");
  const signal = new AbortController().signal;
  const asked = [];
  const shellFor = (mode, prompts = false) => ({ workspace, sandbox: new SandboxManager(mode, [], workspace), prompts,
    approve: async (request) => { asked.push(request.args.command); return false; } });

  const tools = externalDesktopTools(binding, new PermissionEngine([], "ask"), signal, shellFor("workspace-write"));
  assert.ok(tools.specs.some(({ name }) => name === "shell"));
  const written = await tools.call("shell", { command: "echo inside > made.txt && cat made.txt" });
  assert.equal(written.exitCode, 0);
  assert.equal(written.stdout.trim(), "inside");
  assert.equal(await readFile(join(workspace, "made.txt"), "utf8"), "inside\n");
  const peek = await tools.call("shell", { command: `cat ${join(root, "neighbour", "solution.txt")}; cat ../neighbour/solution.txt; ls ..` });
  assert.doesNotMatch(peek.stdout + peek.stderr, /NEIGHBOUR-SECRET/);
  assert.doesNotMatch(peek.stdout, /neighbour/, "the parent folder's entries are not visible");
  await tools.call("shell", { command: `echo x > ${join(root, "neighbour", "planted.txt")}` });
  await assert.rejects(readFile(join(root, "neighbour", "planted.txt")), { code: "ENOENT" });
  await assert.rejects(tools.call("shell", { command: "rm -rf /" }), /dangerous-command check/);
  await assert.rejects(tools.call("shell", {}), /non-empty string/);
  assert.deepEqual(asked, [], "the explicit presets never prompt");

  // An ask rule prompts only when the run's approval mode prompts.
  const rules = new PermissionEngine([{ tool: "bash", pattern: "echo.*", decision: "ask" }], "ask");
  await assert.rejects(externalDesktopTools(binding, rules, signal, shellFor("workspace-write", true)).call("shell", { command: "echo hi" }),
    /declined/);
  assert.deepEqual(asked, ["echo hi"]);
  assert.equal((await externalDesktopTools(binding, rules, signal, shellFor("workspace-write")).call("shell", { command: "echo hi" })).exitCode, 0);

  // Read Only: commands run, but nothing can be written.
  const readOnly = externalDesktopTools(binding, new PermissionEngine([], "ask"), signal, shellFor("read-only"));
  assert.equal((await readOnly.call("shell", { command: "cat made.txt" })).stdout.trim(), "inside");
  assert.notEqual((await readOnly.call("shell", { command: "echo no > other.txt" })).exitCode, 0);
  await assert.rejects(readFile(join(workspace, "other.txt")), { code: "ENOENT" });

  // Without a shell the tool is neither offered nor callable.
  const none = externalDesktopTools(binding, new PermissionEngine([], "ask"), signal);
  assert.ok(!none.specs.some(({ name }) => name === "shell"));
  await assert.rejects(none.call("shell", { command: "echo hi" }), /Unknown tool: shell/);

  // A delegate gets the same shell and no other desktop tool.
  const delegate = externalShellTools(shellFor("workspace-write"), new PermissionEngine([], "ask"), signal);
  assert.deepEqual(delegate.specs.map(({ name }) => name), ["shell"]);
  assert.equal((await delegate.call("shell", { command: "cat made.txt" })).stdout.trim(), "inside");
  await assert.rejects(delegate.call("shell", { command: "rm -rf /" }), /dangerous-command check/);
  await assert.rejects(delegate.call("artifactWrite", { title: "T", content: "C" }), /Unknown tool: artifactWrite/);
});

test("secrets reach one shell command as environment variables and request_secret comes only with Penguin's shell", async (t) => {
  const { workspace, binding } = await fixture(t);
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (probe.status !== "available") return t.skip(`Bubblewrap unavailable: ${probe.detail}`);
  const signal = new AbortController().signal;
  const stored = { DEMO_TOKEN: "demo-secret-value" };
  const requests = [];
  const secrets = {
    async request(args) { requests.push(args); return { stored: ["DEMO_TOKEN"] }; },
    environment(names) {
      const missing = names.filter((name) => !Object.hasOwn(stored, name));
      if (missing.length) throw new Error(`No secret named ${missing.join(", ")} in this chat.`);
      return Object.fromEntries(names.map((name) => [name, stored[name]]));
    },
    scrub: (value) => value,
  };
  const shell = { workspace, sandbox: new SandboxManager("workspace-write", [], workspace), prompts: false, approve: async () => false,
    secretEnvironment: (names) => secrets.environment(names) };
  const tools = externalDesktopTools({ ...binding, secrets }, new PermissionEngine([], "ask"), signal, shell);
  assert.ok(tools.specs.some(({ name }) => name === "request_secret"));
  assert.deepEqual(await tools.call("request_secret", { reason: "Test.", secrets: [{ name: "DEMO_TOKEN", label: "Demo" }] }),
    { stored: ["DEMO_TOKEN"] });
  assert.equal(requests.length, 1);

  const used = await tools.call("shell", { command: 'printf "%s" "${#DEMO_TOKEN}"; printf "|%s" "${OTHER:-unset}"', secrets: ["DEMO_TOKEN"] });
  assert.equal(used.exitCode, 0);
  assert.equal(used.stdout, `${stored.DEMO_TOKEN.length}|unset`);
  // Only for that command: the next one does not have it.
  assert.equal((await tools.call("shell", { command: 'printf "%s" "${DEMO_TOKEN:-unset}"' })).stdout, "unset");
  await assert.rejects(tools.call("shell", { command: "true", secrets: ["MISSING"] }), /No secret named MISSING/);
  await assert.rejects(tools.call("shell", { command: "true", secrets: "DEMO_TOKEN" }), /list of up to 8/);

  // Without secret access (Codex, or a shell without it) the tool is neither offered nor callable, and names are refused.
  const plain = externalDesktopTools({ ...binding, secrets }, new PermissionEngine([], "ask"), signal,
    { ...shell, secretEnvironment: undefined });
  assert.ok(!plain.specs.some(({ name }) => name === "request_secret"));
  await assert.rejects(plain.call("request_secret", { reason: "x", secrets: [] }), /not available/);
  await assert.rejects(plain.call("shell", { command: "true", secrets: ["DEMO_TOKEN"] }), /no secrets are available/);
  const noShell = externalDesktopTools({ ...binding, secrets }, new PermissionEngine([], "ask"), signal);
  assert.ok(!noShell.specs.some(({ name }) => name === "request_secret"));
  // Permission rules apply as to the other tools: deny and ask both withhold it, and a call is refused before the form opens.
  for (const decision of ["deny", "ask"]) {
    const ruled = externalDesktopTools({ ...binding, secrets }, new PermissionEngine([{ tool: "request_secret", decision }], "ask"), signal, shell);
    assert.ok(!ruled.specs.some(({ name }) => name === "request_secret"), decision);
    await assert.rejects(ruled.call("request_secret", { reason: "x", secrets: [{ name: "DEMO_TOKEN", label: "Demo" }] }), /permission rule/);
  }
  assert.equal(requests.length, 1);

  // A delegate's shell uses the chat's secrets too, but cannot ask for new ones.
  const delegate = externalShellTools(shell, new PermissionEngine([], "ask"), signal);
  assert.deepEqual(delegate.specs.map(({ name }) => name), ["shell"]);
  assert.equal((await delegate.call("shell", { command: 'printf "%s" "${#DEMO_TOKEN}"', secrets: ["DEMO_TOKEN"] })).stdout,
    String(stored.DEMO_TOKEN.length));

  // Native runs: request_secret is a host tool, and the provider hands the loop the environment and scrubber.
  const native = desktopTools({ ...binding, secrets });
  assert.ok(native.specs.some(({ name }) => name === "request_secret"));
  assert.deepEqual(native.secrets.environment(["DEMO_TOKEN"]), stored);
  assert.deepEqual(await native.execute("request_secret", { reason: "Again.", secrets: [] }, { callId: "c1" }), { stored: ["DEMO_TOKEN"] });
  assert.equal(desktopTools(binding).secrets, undefined);
  assert.ok(!desktopTools(binding).specs.some(({ name }) => name === "request_secret"));
});

test("ask_user and the Git tools are offered to Penguin's own agent only", async (t) => {
  const { binding, context } = await fixture(t);
  const calls = [];
  const git = {
    commit: async (args, ctx) => { calls.push(["commit", args, typeof ctx.confirm]); return { commit: { sha: "abc" } }; },
    push: async () => ({}),
    pullRequest: async () => ({}),
  };
  const ask = async (args) => { calls.push(["ask", args]); return { answers: [] }; };
  const native = desktopTools({ ...binding, ask, git });
  assert.deepEqual(native.specs.map(({ name }) => name),
    ["artifactWrite", "proposeMemory", "ask_user", "git_commit", "git_push", "git_pull_request"]);
  assert.equal(native.specs.some(({ approval }) => approval === "always"), false, "Git tools ask through confirm, not the marker");
  await native.execute("ask_user", { questions: [] }, context("q1"));
  await native.execute("git_commit", { message: "m" }, { ...context("g1"), confirm: async () => true });
  assert.deepEqual(calls.map(([name]) => name), ["ask", "commit"]);
  assert.equal(calls[1][2], "function");

  const external = externalDesktopTools({ ...binding, ask, git }, new PermissionEngine([], "allow"), new AbortController().signal);
  assert.deepEqual(external.specs.map(({ name }) => name), ["artifactWrite", "proposeMemory"]);
  await assert.rejects(external.call("git_push", {}, "x"), /Unknown tool|not allow/);
  await assert.rejects(external.call("ask_user", { questions: [] }, "y"), /Unknown tool|not allow/);
});
