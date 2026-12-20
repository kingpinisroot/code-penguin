import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { desktopTools, externalDesktopTools } from "../../src/desktop/agent-tools.ts";
import { ArtifactStore } from "../../src/desktop/artifacts.ts";
import { MemoryDraftStore } from "../../src/desktop/memory-drafts.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";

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
