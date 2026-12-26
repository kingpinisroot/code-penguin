// What a saved chat says about text that was shortened to fit: a warning for a shortened answer, a quiet line inside
// the details for tool output and reasoning. Set PENGUIN_TEST_BROWSER to a Chromium-compatible browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendSessionEvent } from "../../src/sessions/index.ts";
import { threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

const long = "Line of text. ".repeat(7000);
const read = id => ({ id, display: { version: 1, title: "Read " + id, category: "read", status: "completed" } });
const helper = id => ({ id, display: { version: 1, title: "delegate_task", category: "agent", status: "completed",
  subagent: { id, name: "Helper " + id, status: "completed", summary: "Done", delegated: true } } });

test("only a shortened answer warns, shortened details say so when opened", threadBrowser, async t => {
  const chats = {
    "One tool": [{ type: "assistant", role: "assistant", content: "Short answer", runtimeInterrupted: false },
      { type: "tool", role: "tool", content: long, name: "Claude Code", runtimeInterrupted: false, activities: [read("a")] }],
    "Two tools": [{ type: "assistant", role: "assistant", content: "Short answer", runtimeInterrupted: false },
      { type: "tool", role: "tool", content: long, name: "Claude Code", runtimeInterrupted: false, activities: [read("a"), read("b")] }],
    "Native tool": [{ type: "assistant", role: "assistant", content: "", tool_calls: [{ id: "c", name: "readFile", args: { path: "a.html" } }] },
      { type: "tool", role: "tool", tool_call_id: "c", name: "readFile", content: long },
      { type: "assistant", role: "assistant", content: "Short answer" }],
    "Two helpers": [{ type: "assistant", role: "assistant", content: "Short answer", runtimeInterrupted: false },
      { type: "tool", role: "tool", content: long, name: "Claude Code", runtimeInterrupted: false, activities: [helper("a"), helper("b")] }],
    "Tool and helper": [{ type: "tool", role: "tool", content: long, name: "Claude Code", runtimeInterrupted: false,
      activities: [helper("a"), read("b")] }],
    "Native helper": [{ type: "assistant", role: "assistant", content: "", tool_calls: [{ id: "c", name: "task", args: { agent: "explore", prompt: "Look" } }] },
      { type: "tool", role: "tool", tool_call_id: "c", name: "task", content: long },
      { type: "assistant", role: "assistant", content: "Short answer" }],
    // Saved by an earlier version, with the marker of an answer.
    "Older tool": [{ type: "tool", role: "tool", content: "Text\n…[response truncated to fit the session event limit]", name: "Claude Code",
      runtimeInterrupted: false, activities: [read("a")] }],
    // The marker is all that is left of this reasoning, so it needs no extra line.
    "Omitted thinking": [{ type: "assistant", role: "assistant", content: "Short answer", reasoning: "[reasoning omitted: session size limit]" }],
    Thinking: [{ type: "assistant", role: "assistant", content: "Short answer", reasoning: long }],
    "Long answer": [{ type: "assistant", role: "assistant", content: long }],
    Short: [{ type: "assistant", role: "assistant", content: "Short answer", reasoning: "Brief" }],
  };
  const { evaluate, until } = await threadPage(t, async create => {
    for (const [title, events] of Object.entries(chats)) {
      const session = await create(title);
      await appendSessionEvent(session, { type: "user", role: "user", content: "Question for " + title });
      for (const event of events) await appendSessionEvent(session, event);
      await appendSessionEvent(session, { type: "meta", runtimeState: "completed" });
    }
  });
  const show = async title => {
    await evaluate(`[...document.querySelectorAll(".session-row")].find(row => row.textContent.includes("${title}")).querySelector(".session").click()`);
    await until(`q("#messages").textContent.includes("Question for ${title}") && !q("#runtime").disabled`);
  };
  const look = async title => {
    await show(title);
    return evaluate(`(() => {
      const notes = [...document.querySelectorAll("#messages .storage-note")];
      const closed = notes.filter(node => node.checkVisibility()).length;
      document.querySelectorAll("#messages details").forEach(node => { node.open = true; });
      return { warnings: [...document.querySelectorAll("#messages .turn-notice")].map(node => node.textContent), closed,
        notes: notes.map(node => node.checkVisibility() && node.parentElement.classList[0] + ": " + node.textContent) };
    })()`);
  };
  const note = "Shortened in the saved chat · up to 64 KB per step";
  assert.deepEqual(await look("One tool"), { warnings: [], closed: 0, notes: ["tool-output: " + note] });
  assert.deepEqual(await look("Two tools"), { warnings: [], closed: 0, notes: ["tool-log: " + note] });
  assert.deepEqual(await look("Native tool"), { warnings: [], closed: 0, notes: ["tool-output: " + note] });
  assert.deepEqual(await look("Two helpers"), { warnings: [], closed: 0, notes: ["tool-log: " + note] });
  assert.deepEqual(await look("Tool and helper"), { warnings: [], closed: 0, notes: ["tool-log: " + note] });

  // The button in a helper row opens the output wherever it is. Nothing else is opened before.
  for (const [title, headings] of [["Two helpers", []], ["Tool and helper", ["Worked for"]]]) {
    await show("Short");
    await show(title);
    assert.deepEqual(await evaluate(`(() => {
      const row = q("#messages .helper-worker");
      row.open = true;
      [...row.querySelectorAll("button")].find(node => node.textContent === "View saved run output").click();
      return { note: q("#messages .storage-note").checkVisibility(), focus: document.activeElement.textContent,
        headings: [...document.querySelectorAll("#messages .activity-title")].filter(node => node.checkVisibility()).map(node => node.textContent.slice(0, 10)) };
    })()`), { note: true, focus: "Saved run output", headings });
  }
  assert.deepEqual(await look("Native helper"), { warnings: [], closed: 0, notes: ["tool-output: " + note] });
  assert.deepEqual(await look("Older tool"), { warnings: [], closed: 0, notes: ["tool-output: " + note] });
  assert.deepEqual(await look("Omitted thinking"), { warnings: [], closed: 0, notes: [] });
  assert.deepEqual(await look("Thinking"), { warnings: [], closed: 0, notes: ["reasoning: " + note] });
  assert.deepEqual(await look("Long answer"), { warnings: ["The saved answer is shortened. A chat keeps up to 64 KB per step."], closed: 0, notes: [] });
  assert.deepEqual(await look("Short"), { warnings: [], closed: 0, notes: [] });
});
