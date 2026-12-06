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
