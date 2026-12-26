import assert from "node:assert/strict";
import { test } from "node:test";

import { inboxEntries } from "../../src/desktop/approval-inbox-model.ts";
import { resolveSandboxStatus, sessionNeedsAttention } from "../../src/desktop/sandbox-status.ts";

const approval = (id, extra = {}) => ({
  id, runId: "run-1", sessionId: "sess-1", projectId: "proj-1", kind: "tool", tool: "bash", reason: "Run it",
  summary: `summary ${id}`, args: { command: "ls" }, canRemember: true, createdAt: 10, expiresAt: 1000,
  batchIndex: 1, batchCount: 1, eventSeq: 1, redacted: true, ...extra,
});

test("inbox requests are oldest first with chat labels, ownership, jumps and decision capability", () => {
  const projects = [{ id: "proj-1", name: "Alpha" }, { id: "proj-2", name: "Beta" }];
  const chats = [{ id: "sess-title", title: "Chat Title", projectId: "proj-1" }];
  const list = [
    approval("a1", { createdAt: 20, sessionId: "sess-title", projectId: "proj-1", runId: "run-2",
      title: "Approval title", summary: "Run secrets", kind: "input", form: "secrets" }),
    approval("a2", { createdAt: 10, sessionId: "sess-current", projectId: "proj-2", runId: "run-2",
      title: "Fallback title", kind: "input", form: "questions", risk: { level: "high", signals: ["hidden-content"] } }),
    approval("a3", { createdAt: 15, sessionId: null, projectId: null, runId: "run-1",
      title: "Detached", kind: "elicitation", summary: "MCP elicitation",
      risk: { level: "medium", signals: ["network"] } }),
    approval("a4", { createdAt: 5, sessionId: null, projectId: null, runId: "run-x", title: null,
      kind: "permission", summary: "Permission grant", expiresAt: 2000 }),
    approval("a5", { createdAt: 12, sessionId: "sess-run", projectId: "proj-2", runId: "run-1",
      title: null, kind: "tool", tool: "bash", summary: "bash: ls" }),
  ];
  const entries = inboxEntries({ approvals: list, chats, projects, current: { sessionId: "sess-current", runId: "run-1" } });
  assert.deepEqual(entries.map((entry) => entry.key), ["a4", "a2", "a5", "a3", "a1"]);
  assert.equal(entries.every((entry) => entry.type === "request"), true);
  assert.deepEqual(Object.keys(entries[0]).sort(), [
    "approval", "canDecideHere", "createdAt", "expiresAt", "isCurrentChat", "jump", "key", "kind", "ownerLabel",
    "projectId", "projectName", "runId", "sessionId", "summary", "title", "type",
  ]);
  for (const entry of entries) {
    const source = list.find((item) => item.id === entry.key);
    assert.equal(entry.approval, source);
    assert.equal(entry.runId, source.runId);
    assert.equal(entry.summary, source.summary);
    assert.equal(entry.createdAt, source.createdAt);
    assert.equal(entry.expiresAt, source.expiresAt);
  }

  const [a4, a2, a5, a3, a1] = entries;
  assert.deepEqual(
    { kind: a4.kind, sessionId: a4.sessionId, projectId: a4.projectId, projectName: a4.projectName, title: a4.title,
      isCurrentChat: a4.isCurrentChat, ownerLabel: a4.ownerLabel, canDecideHere: a4.canDecideHere, jump: a4.jump, expiresAt: a4.expiresAt },
    { kind: "permission", sessionId: null, projectId: null, projectName: null, title: "New chat",
      isCurrentChat: false, ownerLabel: "Other chat", canDecideHere: true, jump: null, expiresAt: 2000 },
  );
  assert.deepEqual(
    { kind: a2.kind, sessionId: a2.sessionId, projectId: a2.projectId, projectName: a2.projectName, title: a2.title,
      isCurrentChat: a2.isCurrentChat, ownerLabel: a2.ownerLabel, canDecideHere: a2.canDecideHere, jump: a2.jump },
    { kind: "questions", sessionId: "sess-current", projectId: "proj-2", projectName: "Beta", title: "Fallback title",
      isCurrentChat: true, ownerLabel: "Current chat", canDecideHere: false,
      jump: { sessionId: "sess-current", projectId: "proj-2", runId: "run-2", approvalId: "a2" } },
  );
  assert.deepEqual(
    { kind: a5.kind, sessionId: a5.sessionId, projectId: a5.projectId, projectName: a5.projectName, title: a5.title,
      isCurrentChat: a5.isCurrentChat, ownerLabel: a5.ownerLabel, canDecideHere: a5.canDecideHere, jump: a5.jump },
    { kind: "approval", sessionId: "sess-run", projectId: "proj-2", projectName: "Beta", title: "New chat",
      isCurrentChat: true, ownerLabel: "Current chat", canDecideHere: true,
      jump: { sessionId: "sess-run", projectId: "proj-2", runId: "run-1", approvalId: "a5" } },
  );
  assert.deepEqual(
    { kind: a3.kind, title: a3.title, isCurrentChat: a3.isCurrentChat, ownerLabel: a3.ownerLabel,
      canDecideHere: a3.canDecideHere, jump: a3.jump },
    { kind: "elicitation", title: "Detached", isCurrentChat: true, ownerLabel: "Current chat", canDecideHere: true, jump: null },
  );
  assert.deepEqual(
    { kind: a1.kind, sessionId: a1.sessionId, projectName: a1.projectName, title: a1.title,
      isCurrentChat: a1.isCurrentChat, ownerLabel: a1.ownerLabel, canDecideHere: a1.canDecideHere, jump: a1.jump },
    { kind: "secrets", sessionId: "sess-title", projectName: "Alpha", title: "Chat Title",
      isCurrentChat: false, ownerLabel: "Other chat", canDecideHere: true,
      jump: { sessionId: "sess-title", projectId: "proj-1", runId: "run-2", approvalId: "a1" } },
  );
});

test("inbox continuations include ended chats, skip busy and archived ones and sort by latest update", () => {
  const projects = [{ id: "proj-1", name: "Alpha" }, { id: "proj-2", name: "Beta" }];
  const chats = [
    { id: "s-current", title: "Current chat title", projectId: "proj-1",
      updatedAt: "1970-01-01T00:00:04.000Z", runEnd: { state: "paused" } },
    { id: "s-turns", projectId: "proj-2", updatedAt: 3000, runEnd: { state: "failed", reason: "turns" } },
    { id: "s-loop", title: "Loop", projectId: "proj-1", updatedAt: "not-a-date", runEnd: { state: "failed", reason: "loop-guard" } },
    { id: "s-undated", runEnd: { state: "failed", reason: "turns" } },
    { id: "s-archived", archived: true, projectId: "proj-1", updatedAt: 99_999, runEnd: { state: "paused" } },
    { id: "s-running", projectId: "proj-1", updatedAt: 99_999, runEnd: { state: "paused" } },
    { id: "s-failed", projectId: "proj-1", updatedAt: 99_999, runEnd: { state: "failed", reason: "context" } },
    { id: "s-busy", projectId: "proj-1", updatedAt: 99_999, runEnd: { state: "paused" } },
    { id: "s-override", projectId: "proj-1", updatedAt: 5000, runEnd: { state: "failed", reason: "other" } },
    { id: "s-override-null", projectId: "proj-1", updatedAt: 5001, runEnd: { state: "paused" } },
    { id: "s-fallback", projectId: "proj-1", updatedAt: 2500, runEnd: { state: "failed", reason: "loop-guard" } },
  ];
  const outcomes = new Map([
    ["s-override", { end: { state: "paused" } }],
    ["s-override-null", { end: { state: "failed", reason: "other" } }],
    ["s-fallback", {}],
  ]);
  const approvals = [approval("busy-approval", { sessionId: "s-busy", createdAt: 1 })];
  const entries = inboxEntries({
    approvals, chats, outcomes, projects,
    runningSessionIds: ["s-running", null, undefined],
    current: { sessionId: "s-current", runId: "run-z" },
  });

  assert.deepEqual(entries.map((entry) => [entry.key, entry.type]), [
    ["busy-approval", "request"],
    ["continue:s-override", "continuation"],
    ["continue:s-current", "continuation"],
    ["continue:s-turns", "continuation"],
    ["continue:s-fallback", "continuation"],
    ["continue:s-loop", "continuation"],
    ["continue:s-undated", "continuation"],
  ]);
  const continuations = entries.slice(1);
  for (const entry of continuations) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "canDecideHere", "isCurrentChat", "jump", "key", "kind", "ownerLabel", "projectId", "projectName",
      "sessionId", "title", "type", "updatedAt",
    ]);
    assert.equal(entry.canDecideHere, false);
  }
  const byKey = Object.fromEntries(entries.map((entry) => [entry.key, entry]));
  assert.deepEqual(
    { kind: byKey["continue:s-override"].kind, updatedAt: byKey["continue:s-override"].updatedAt,
      title: byKey["continue:s-override"].title, projectName: byKey["continue:s-override"].projectName,
      isCurrentChat: byKey["continue:s-override"].isCurrentChat, ownerLabel: byKey["continue:s-override"].ownerLabel,
      jump: byKey["continue:s-override"].jump },
    { kind: "paused", updatedAt: 5000, title: "New chat", projectName: "Alpha",
      isCurrentChat: false, ownerLabel: "Other chat", jump: { sessionId: "s-override", projectId: "proj-1" } },
  );
  assert.deepEqual(
    { kind: byKey["continue:s-current"].kind, updatedAt: byKey["continue:s-current"].updatedAt,
      title: byKey["continue:s-current"].title, isCurrentChat: byKey["continue:s-current"].isCurrentChat,
      ownerLabel: byKey["continue:s-current"].ownerLabel, jump: byKey["continue:s-current"].jump },
    { kind: "paused", updatedAt: 4000, title: "Current chat title", isCurrentChat: true, ownerLabel: "Current chat",
      jump: { sessionId: "s-current", projectId: "proj-1" } },
  );
  assert.equal(byKey["continue:s-turns"].kind, "turn-limit");
  assert.equal(byKey["continue:s-turns"].updatedAt, 3000);
  assert.equal(byKey["continue:s-turns"].title, "New chat");
  assert.equal(byKey["continue:s-turns"].projectName, "Beta");
  assert.equal(byKey["continue:s-fallback"].kind, "loop-guard", "an outcomes entry without an end falls back to the chat list");
  assert.equal(byKey["continue:s-loop"].kind, "loop-guard");
  assert.equal(byKey["continue:s-loop"].updatedAt, null);
  assert.equal(byKey["continue:s-loop"].title, "Loop");
  assert.equal(byKey["continue:s-undated"].updatedAt, null);
  assert.equal(byKey["continue:s-undated"].projectId, null);
  assert.equal(byKey["continue:s-undated"].projectName, null);
  for (const skipped of ["s-archived", "s-running", "s-failed", "s-busy", "s-override-null"]) {
    assert.equal(byKey[`continue:${skipped}`], undefined, skipped);
  }
});

test("a chat needs attention for approvals first, then a run to continue only when nothing runs", () => {
  assert.equal(sessionNeedsAttention({ pendingApprovals: 2 }), "approval");
  assert.equal(sessionNeedsAttention({ pendingApprovals: 1, running: true, runEnd: { state: "paused" } }), "approval");
  assert.equal(sessionNeedsAttention({}), null);
  assert.equal(sessionNeedsAttention({ pendingApprovals: 0, running: true, runEnd: { state: "paused" } }), null);
  assert.equal(sessionNeedsAttention({ running: true }), null);
  assert.equal(sessionNeedsAttention({ runEnd: { state: "paused" } }), "paused");
  assert.equal(sessionNeedsAttention({ runEnd: { state: "failed", reason: "turns" } }), "turn-limit");
  assert.equal(sessionNeedsAttention({ runEnd: { state: "failed", reason: "loop-guard" } }), "loop-guard");
  assert.equal(sessionNeedsAttention({ runEnd: { state: "failed", reason: "context" } }), null);
  assert.equal(sessionNeedsAttention({ runEnd: { state: "completed" } }), null);
  assert.equal(sessionNeedsAttention({ runEnd: null }), null);
});

test("sandbox status reads an active run policy before the next message's settings", () => {
  assert.equal(resolveSandboxStatus({}), null);
  assert.equal(resolveSandboxStatus({ run: { policy: "unknown" }, permission: { shell: "workspace-write" } }), null);
  assert.equal(resolveSandboxStatus({ run: { policy: null }, effective: { effectiveMode: "read-only" } }), null);

  assert.deepEqual(resolveSandboxStatus({
    run: { policy: "workspace-write" },
    permission: { shell: "off" },
    runtime: { id: "penguin", session: "local" },
    effective: { effectiveMode: "off", effectiveNetwork: "host", enforcement: { status: "full" } },
    trust: { trusted: true },
  }), {
    mode: "sandboxed", label: "Sandboxed", source: "run", access: "workspace-write",
    runtime: null, available: null, network: null, projectSettings: "active",
  });
  assert.deepEqual(resolveSandboxStatus({ run: { policy: "read-only" }, runtime: { id: "penguin" } }), {
    mode: "read-only", label: "Read only", source: "run", access: "read-only",
    runtime: null, available: null, network: null, projectSettings: null,
  });
  assert.deepEqual(resolveSandboxStatus({ run: { policy: "full-access" }, trust: { trusted: false } }), {
    mode: "off", label: "No sandbox", source: "run", access: "off",
    runtime: null, available: null, network: "host", projectSettings: "restricted",
  });
  assert.deepEqual(resolveSandboxStatus({
    run: { policy: "full-access" }, runtime: { id: "codex", label: "Codex", session: "vendor" },
    trust: { trusted: true, review: { at: 1 } },
  }), {
    mode: "off", label: "No sandbox", source: "run", access: "off",
    runtime: "Codex", available: null, network: "host", projectSettings: "review",
  });
});

test("sandbox status derives availability, network, runtime and project settings for the next message", () => {
  assert.deepEqual(resolveSandboxStatus({ permission: { shell: "read-only" } }), {
    mode: "read-only", label: "Read only", source: "next", access: "read-only",
    runtime: null, available: null, network: null, projectSettings: null,
  });
  assert.deepEqual(resolveSandboxStatus({ permission: { shell: "workspace-write" }, runtime: { id: "penguin", session: "local" } }), {
    mode: "sandboxed", label: "Sandboxed", source: "next", access: "workspace-write",
    runtime: null, available: null, network: null, projectSettings: null,
  });
  assert.deepEqual(resolveSandboxStatus({ permission: { shell: "off" } }), {
    mode: "off", label: "No sandbox", source: "next", access: "off",
    runtime: null, available: null, network: "host", projectSettings: null,
  });

  assert.deepEqual(resolveSandboxStatus({
    permission: { shell: "workspace-write" },
    effective: { effectiveMode: "read-only", effectiveNetwork: "host", enforcement: { status: "full" } },
  }), {
    mode: "read-only", label: "Read only", source: "next", access: "read-only",
    runtime: null, available: true, network: "host", projectSettings: null,
  });
  assert.equal(resolveSandboxStatus({
    permission: { shell: "workspace-write" },
    effective: { effectiveMode: "workspace-write", enforcement: { status: "partial" } },
  }).available, false);
  assert.equal(resolveSandboxStatus({
    permission: { shell: "workspace-write" }, effective: { effectiveMode: "workspace-write" },
  }).available, null);
  assert.deepEqual(resolveSandboxStatus({
    permission: { shell: "workspace-write" },
    effective: { effectiveMode: "workspace-write", effectiveNetwork: "blocked" },
  }).network, "blocked");
  assert.deepEqual(resolveSandboxStatus({ permission: { shell: "workspace-write" }, effective: { effectiveNetwork: "blocked" } }), {
    mode: "sandboxed", label: "Sandboxed", source: "next", access: "workspace-write",
    runtime: null, available: null, network: "blocked", projectSettings: null,
  });
  assert.equal(resolveSandboxStatus({ permission: { shell: "workspace-write" }, effective: {} }).network, null);
  assert.deepEqual(resolveSandboxStatus({
    permission: { shell: "off" }, effective: { effectiveMode: "off", effectiveNetwork: "blocked", enforcement: { status: "full" } },
  }), {
    mode: "off", label: "No sandbox", source: "next", access: "off",
    runtime: null, available: null, network: "host", projectSettings: null,
  });

  assert.deepEqual(resolveSandboxStatus({
    permission: { shell: "workspace-write" },
    runtime: { id: "codex", label: "Codex", session: "vendor" },
    effective: { effectiveMode: "read-only", effectiveNetwork: "host", enforcement: { status: "full" } },
    trust: { trusted: true },
  }), {
    mode: "vendor", label: "Runtime sandbox", source: "next", access: "read-only",
    runtime: "Codex", available: true, network: null, projectSettings: "active",
  });
  assert.equal(resolveSandboxStatus({
    permission: { shell: "workspace-write" }, runtime: { id: "opencode", session: "vendor" },
  }).runtime, "opencode");

  assert.equal(resolveSandboxStatus({ permission: { shell: "workspace-write" }, trust: { trusted: false } }).projectSettings, "restricted");
  assert.equal(resolveSandboxStatus({ permission: { shell: "workspace-write" }, trust: { trusted: true, review: { at: 1 } } }).projectSettings, "review");
  assert.equal(resolveSandboxStatus({ permission: { shell: "workspace-write" }, trust: { trusted: false, review: {} } }).projectSettings, "review");
  assert.equal(resolveSandboxStatus({ permission: { shell: "workspace-write" }, trust: null }).projectSettings, null);
});
