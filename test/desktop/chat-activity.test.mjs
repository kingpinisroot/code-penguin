import assert from "node:assert/strict";
import { test } from "node:test";
import { backgroundDelivery, updateActivityTimers, activityDisclosures, activityTitle, conversationActivity, helperState, helperStatus, formatDuration, helperDetail } from "../../src/desktop/chat-activity.js";

test("activity headings keep the first occurrence of each phrase", () => {
  assert.equal(activityTitle(["command", "web", "command", "mcp", "other"]), "Ran commands, searched the web, used tools");
  assert.equal(activityTitle(["read", "search", "edit"]), "Read files, searched files, edited files");
});

test("activity merges bounded displays and helper events independently for each chat", () => {
  const page = { id: "s1", url: "https://example.org/" };
  const saved = { sources: [page], subagents: [], limits: { sources: 2 }, truncated: { sources: false } };
  const chat = conversationActivity(saved);
  const other = conversationActivity(saved);
  assert.equal(chat.receive("message", { content: "https://ignored.example.org/" }), false);
  assert.equal(chat.receive("tool_end", { display: { sources: [page] } }), false);
  assert.equal(chat.receive("runtime_activity", { display: { sources: [{ id: "s2" }, { id: "s3" }] } }), true);
  assert.deepEqual([...chat.sources.keys()], ["s1", "s2"]);
  assert.equal(chat.truncated.sources, true);
  chat.receive("agent_started", { id: "a", name: "explore", task: "Find calls", prompt: "RAW" });
  assert.equal(chat.agents.get("a").status, "running");
  chat.receive("agent_finished", { id: "a", name: "explore", status: "completed", summary: "Found two", output: "RAW" });
  assert.equal(chat.agents.size, 1);
  assert.equal(chat.agents.get("a").task, "Find calls");
  assert.equal(chat.agents.get("a").summary, "Found two");
  assert.doesNotMatch(JSON.stringify(chat.agents.get("a")), /RAW/);
  assert.equal(other.agents.size, 0);
  assert.equal(other.sources.size, 1);
  assert.equal(other.truncated.sources, false);
});

test("saved and streaming helpers keep target metadata across partial finishes", () => {
  const target = { runtime: "penguin", runtimeLabel: "Penguin", provider: "faik", providerLabel: "Faik",
    model: "gpt-6.2-sol", effort: "high", background: true, delegated: true };
  const chat = conversationActivity({ subagents: [{ id: "saved", status: "completed", ...target }] });
  chat.receive("agent_started", { id: "live", name: "Review", turnId: "t", prompt: "Check changes", ...target });
  const started = chat.agents.get("live");
  assert.deepEqual(started.entries, [{ kind: "task", text: "Check changes" }]);
  chat.receive("agent_finished", { id: "live", status: "failed", error: "No access", output: "RAW", model: null });
  const finished = chat.agents.get("live");
  for (const agent of [chat.agents.get("saved"), started, finished]) {
    for (const [key, value] of Object.entries(target)) assert.equal(agent[key], value, key);
  }
  assert.deepEqual([finished.name, finished.task, finished.turnId, finished.error, finished.output],
    ["Review", "Check changes", "t", "No access", undefined]);
  chat.receive("agent_started", { id: "external", task: "Search" });
  chat.receive("agent_finished", { id: "external", ...target, status: "completed" });
  assert.equal(chat.agents.get("external").providerLabel, "Faik");
});

test("helper details show the target, metrics and literal failure reason without requiring metadata", () => {
  const el = (tag, text, cls) => ({ tag, text, cls, children: [], append(...items) { this.children.push(...items); } });
  const agent = { runtimeLabel: "OpenCode", model: "subq/subq-savant-1.4", status: "stopped",
    task: "Read", summary: "Partial", error: "<img src=x> denied", toolsUsed: ["grep"], durationMs: 200, turns: 1 };
  const [meta, ...sections] = helperDetail(el, agent, ms => ms + " ms").children;
  assert.equal(meta.children[0].text, "OpenCode · subq/subq-savant-1.4");
  assert.equal(meta.children[1], "stopped · 1 turn · 200 ms · grep");
  assert.deepEqual(sections.map(item => item.text), ["Task", "Read", "Result", "Partial", "Error", agent.error]);
  assert.equal(sections.at(-1).cls, "danger");
  assert.deepEqual(helperDetail(el, { status: "completed" }, () => "").children[0].children, ["completed"]);
});

test("activity durations stay compact and switch to whole seconds from one second", () => {
  assert.equal(formatDuration(0), "0 ms");
  assert.equal(formatDuration(999), "999 ms");
  assert.equal(formatDuration(1000), "1 s");
  assert.equal(formatDuration(1500), "1 s");
  assert.equal(formatDuration(1999), "1 s");
  assert.equal(formatDuration(59_999), "59 s");
  assert.equal(formatDuration(60_000), "1m 0s");
  assert.equal(formatDuration(65_000), "1m 5s");
  assert.equal(formatDuration(65_999), "1m 5s");
  assert.equal(formatDuration(-1), "");
  assert.equal(formatDuration(Number.NaN), "");
});

test("activity disclosures restore open state, focus and running timers per turn", () => {
  const previous = globalThis.document;
  const timer = (dataset, text = "") => ({ dataset: { ...dataset }, textContent: text });
  const fake = (classes, { dataset = {}, open = false, turnId, callId, elapsed } = {}) => {
    const summary = { focus() { globalThis.document.activeElement = summary; } };
    const node = {
      classList: Object.assign(classes.slice(), { contains: name => classes.includes(name) }),
      dataset: { ...(callId ? { callId } : {}), ...dataset }, open, elapsed, firstElementChild: summary,
      closest: selector => selector === ".chat-turn" ? { dataset: { turnId } }
        : selector === "[data-call-id]" && callId ? { dataset: { callId } } : null,
      querySelector: selector => selector === ".tool-elapsed" ? elapsed : null,
    };
    return { node, summary };
  };
  try {
    globalThis.document = { activeElement: null };
    const running = fake(["tool-status"], { turnId: "t1", callId: "c", open: true,
      dataset: { lifecycle: "running" }, elapsed: timer({ startedAt: "1000" }, "0.5 s") });
    const helper = fake(["helper-collapsible"], { turnId: "t1", callId: "a", dataset: { collapseKey: "explore:task" } });
    const saved = fake(["tool-status"], { turnId: "t2", callId: "c",
      dataset: { lifecycle: "pending" }, elapsed: timer({ elapsedMs: "2500" }, "2.5 s") });
    const turnSummary = fake(["turn-summary"], { turnId: "t2", open: true });
    const nodes = [running.node, helper.node, saved.node, turnSummary.node];
    globalThis.document.activeElement = running.summary;
    const restore = activityDisclosures({ querySelectorAll: () => nodes });
    running.node.open = false;
    helper.node.open = true;
    saved.node.open = true;
    turnSummary.node.open = false;
    running.node.elapsed.textContent = "";
    saved.node.elapsed.textContent = "";
    restore();
    // Keys are turn-scoped, so identical call IDs in two turns restore independently.
    assert.deepEqual(nodes.map(node => node.open), [true, false, false, true]);
    assert.equal(running.node.elapsed.textContent, "0.5 s");
    assert.equal(saved.node.elapsed.textContent, "2.5 s");
    // A rebuilt running row keeps counting from its saved start instead of resetting.
    assert.equal(Number(running.node.elapsed.dataset.startedAt), 1000);
    assert.equal(Number(saved.node.elapsed.dataset.elapsedMs), 2500);
    assert.equal(globalThis.document.activeElement, running.summary);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("a working subagent reports its state, its tool and when it last moved", () => {
  const { agents, receive } = conversationActivity();
  const line = now => helperStatus([...agents.values()], now);
  receive("agent_started", { id: "a", name: "explore", task: "Look", status: "queued", canStop: true }, 1000);
  assert.deepEqual([line(60_000), agents.get("a").canStop], ["Subagent queued", true]);
  receive("agent_status", { id: "a", status: "running", activity: "starting" }, 2000);
  receive("agent_event", { id: "a", event: { type: "tool_start", data: { id: "t", name: "mcp__exa__search", display: {} } } }, 3000);
  assert.equal(line(15_000), "Subagent working · exa / search · 12s ago");
  receive("agent_status", { id: "a", status: "waiting_approval" }, 4000);
  assert.equal(line(90_000), "Subagent waiting for approval");
  receive("agent_status", { id: "a", status: "running" }, 5000);
  receive("agent_event", { id: "a", event: { type: "tool_end", data: { id: "t", name: "mcp__exa__search", display: {} } } }, 6000);
  assert.equal(line(7000), "Subagent working · thinking · just now");

  receive("agent_started", { id: "b", name: "review", task: "Check", status: "running" }, 7000);
  receive("agent_delta", { id: "b", text: "Hi" }, 8000);
  assert.equal(line(130_000), "2 subagents working · writing · 2m ago");
  receive("agent_status", { id: "a", status: "stopping" }, 9000);
  receive("agent_status", { id: "a", status: "running" }, 9500);
  assert.equal(helperState(agents.get("a")), "stopping", "nothing but the end follows a stop");
  receive("agent_finished", { id: "b", status: "completed" }, 10_000);
  assert.equal(line(10_000), "Subagent stopping");
  receive("agent_finished", { id: "a", status: "stopped", error: "The user stopped this subagent before it finished." }, 11_000);
  assert.deepEqual([line(11_000), helperState(agents.get("a"))], ["", "stopped"]);
});

test("timer ticks only touch the elapsed label, independent of tool chain length", () => {
  const label = { textContent: "" };
  const group = {
    dataset: { startedAt: String(Date.now() - 3000) },
    firstElementChild: { querySelector(selector) {
      assert.equal(selector, ".activity-elapsed");
      return label;
    } },
    querySelectorAll() { assert.fail("a tick must not rescan the tool rows"); },
  };
  const root = { querySelectorAll: () => [group] };
  updateActivityTimers(root);
  assert.match(label.textContent, /3.*s/);
  group.dataset.untimed = "";
  updateActivityTimers(root);
  assert.equal(label.textContent, "");
});

test("background delivery uses structured outcomes and falls back to known helpers or IDs", () => {
  const agents = new Map([["a", { name: "Review", status: "running" }], ["b", { status: "completed", summary: "OK" }]]);
  const delivery = backgroundDelivery({ taskIds: ["a", "b"], outcomes: [
    { id: "a", status: "failed", error: "Access\n denied", summary: "Ignored" },
  ] }, agents);
  assert.deepEqual(delivery, { label: "Code Penguin delivered 2 helper results", results: [
    { name: "Review", status: "failed", text: "Access denied" },
    { name: "b", status: "completed", text: "OK" },
  ] });
  assert.deepEqual(backgroundDelivery({ taskIds: ["c"] }, agents), {
    label: "Code Penguin delivered 1 helper result", results: [{ name: "c", status: "delivered", text: "" }],
  });
});
