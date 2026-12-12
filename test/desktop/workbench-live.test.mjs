import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { watchWorkspace } from "../../src/desktop/workbench-live.js";

test("workbench decodes split NDJSON, handles partial watches and refreshes after a disconnect", async (t) => {
  globalThis.window = new EventTarget();
  const status = {};
  const updates = [];
  let attempts = 0;
  let signal;
  let channel;
  const encoder = new TextEncoder();
  const send = (event) => {
    const line = JSON.stringify({ projectId: "project", ...event }) + "\n";
    channel.enqueue(encoder.encode(line.slice(0, 7)));
    channel.enqueue(encoder.encode(line.slice(7)));
  };
  const stop = watchWorkspace({ status, projectId: "project", refresh: event => updates.push(event?.type ?? "all"),
    async request(path, method, _, raw, abort) {
      assert.equal(path, "/api/workbench/events?projectId=project");
      assert.equal(method, "GET");
      assert.equal(raw, true);
      attempts++;
      signal = abort;
      return new Response(new ReadableStream({ start(controller) { channel = controller; } }));
    } });
  t.after(() => { stop(); delete globalThis.window; });
  send({ type: "ready", limited: true });
  send({ type: "git_changed", projectId: "other" });
  send({ type: "workspace_changed", paths: ["file"] });
  await delay(10);
  assert.match(status.textContent, /Partial/);
  window.dispatchEvent(new Event("focus"));
  assert.deepEqual(updates, ["workspace_changed", "all"]);
  channel.close();
  await delay(10);
  assert.match(status.textContent, /Reconnecting/);
  assert.equal(attempts, 1);
  for (let i = 0; i < 80 && attempts === 1; i++) await delay(25);
  assert.equal(attempts, 2);
  send({ type: "ready" });
  send({ type: "git_changed" });
  await delay(10);
  assert.equal(status.hidden, true);
  assert.deepEqual(updates.slice(2), ["all", "git_changed"]);
  stop();
  channel.close();
  assert.ok(signal.aborted);
});
