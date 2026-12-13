import assert from "node:assert/strict";
import test from "node:test";
import { BackendBridge } from "../../tui/src/bridge.ts";

test("switching sessions during a run leaves cancellation bound to the returned run ID", async (t) => {
  const saved = process.env.PENGUIN_BACKEND_ENTRY;
  const originalBun = globalThis.Bun;
  const requests = [];
  let output;
  let exited;
  process.env.PENGUIN_BACKEND_ENTRY = "/fake/penguin.js";
  globalThis.Bun = {
    spawn: () => ({
      exited: new Promise((resolve) => { exited = resolve; }),
      stdout: new ReadableStream({ start(controller) { output = controller; } }),
      stdin: {
        write(line) {
          const request = JSON.parse(line);
          requests.push(request);
          const values = {
            startRun: { runId: "backend-run-a", sessionId: "session-a" },
            loadSession: { id: request.payload?.sessionId },
            abortRun: { aborted: true },
          };
          reply({ type: "result", id: request.id, data: values[request.type] });
        },
        flush() {},
        end() { output.close(); exited(0); },
      },
    }),
  };
  const reply = (message) => output.enqueue(new TextEncoder().encode(JSON.stringify(message) + "\n"));
  const bridge = new BackendBridge();
  t.after(async () => {
    await bridge.close();
    globalThis.Bun = originalBun;
    if (saved === undefined) delete process.env.PENGUIN_BACKEND_ENTRY;
    else process.env.PENGUIN_BACKEND_ENTRY = saved;
  });

  await bridge.request("startRun", { sessionId: "session-a" });
  assert.equal((await bridge.request("loadSession", { sessionId: "session-b" })).id, "session-b");
  await bridge.abortRun();
  assert.deepEqual(requests.at(-1).payload, { runId: "backend-run-a" });

  reply({ type: "event", event: "runFinished", data: { runId: "backend-run-a", value: { status: "aborted" } } });
  await bridge.request("loadSession", { sessionId: "session-b" });
  await bridge.abortRun();
  assert.equal(requests.filter(({ type }) => type === "abortRun").length, 1);
});

test("backend messages are stripped of terminal control sequences before rendering", async (t) => {
  const saved = process.env.PENGUIN_BACKEND_ENTRY;
  const originalBun = globalThis.Bun;
  let output;
  let exited;
  process.env.PENGUIN_BACKEND_ENTRY = "/fake/penguin.js";
  globalThis.Bun = {
    spawn: () => ({
      exited: new Promise((resolve) => { exited = resolve; }),
      stdout: new ReadableStream({ start(controller) { output = controller; } }),
      stdin: {
        write(line) {
          const request = JSON.parse(line);
          output.enqueue(new TextEncoder().encode(JSON.stringify({
            type: "result", id: request.id, data: { title: "Session\x1b]52;c;cm0=\x07 one", events: [{ content: "hi\u009b2J" }] },
          }) + "\n"));
        },
        flush() {},
        end() { output.close(); exited(0); },
      },
    }),
  };
  const bridge = new BackendBridge();
  t.after(async () => {
    await bridge.close();
    globalThis.Bun = originalBun;
    if (saved === undefined) delete process.env.PENGUIN_BACKEND_ENTRY;
    else process.env.PENGUIN_BACKEND_ENTRY = saved;
  });
  const events = [];
  bridge.onMessage((message) => events.push(message));
  const loaded = await bridge.request("loadSession", { sessionId: "s" });
  assert.deepEqual(loaded, { title: "Session one", events: [{ content: "hi" }] });
  output.enqueue(new TextEncoder().encode(JSON.stringify({
    type: "event", event: "runEvent", data: { value: { content: "\x1b]8;;https://evil\x1b\\label\x1b]8;;\x1b\\\r\nnext" } },
  }) + "\n"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.at(-1).data.value.content, "label\nnext");
});
