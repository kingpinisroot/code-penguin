import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { normalizeHistory, runAgentLoop } from "../../src/core/loop.ts";

test("assistant reasoning stays on the conversation for the next request and through history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-reasoning-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "a.txt"), "alpha");
  const requests = [];
  let turn = 0;
  const provider = {
    id: "scripted",
    async chat(request) {
      requests.push(structuredClone(request.messages));
      return turn++ === 0
        ? { content: "", reasoning: "Read the file first.", toolCalls: [{ id: "c1", name: "readFile", args: { path: "a.txt" } }], finishReason: "tool_calls" }
        : { content: "done", toolCalls: [], finishReason: "stop" };
    },
  };
  await runAgentLoop({
    prompt: "Read a.txt", workspace: dir, provider, permissionMode: "bypass",
    history: [
      { role: "user", content: "Earlier" },
      { role: "assistant", content: "Earlier answer", reasoning: "Earlier thought" },
      { role: "assistant", content: "No reasoning", reasoning: "" },
    ],
  });
  const assistants = requests[1].filter(({ role }) => role === "assistant");
  assert.deepEqual(assistants.map((message) => message.reasoning), ["Earlier thought", undefined, "Read the file first."]);
  assert.ok(!Object.hasOwn(assistants[1], "reasoning"));
  assert.deepEqual(normalizeHistory([{ role: "user", content: "x" }, { role: "assistant", content: "y", reasoning: "z" }])[1],
    { role: "assistant", content: "y", toolCalls: undefined, reasoning: "z" });
});
