// Agent settings reach every runtime: vendor runtimes get the structured
// behavior lines each turn and never the custom or workflow free text.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { saveUserTheme } from "../../src/config/index.ts";
import { agentPreferences, externalAgentPreferences } from "../../src/runtime/prompt.ts";
import { DEFAULT_AGENT } from "../../src/runtime/settings.ts";

const FREE_TEXT = { promptMode: "advanced", customInstructions: "PRIVATE-CUSTOM-TEXT", workflowInstructions: "PRIVATE-WORKFLOW-TEXT" };
const peer = (name) => fileURLToPath(new URL(name, import.meta.url));

test("external preferences carry every behavior setting but no free text", () => {
  const agent = { ...DEFAULT_AGENT, ...FREE_TEXT, autonomy: 12, alwaysPlan: true, communication: "concise" };
  const text = externalAgentPreferences(agent);
  for (const line of agentPreferences(agent).behavior) assert.ok(text.includes(line), line);
  assert.match(text, /Autonomy 12\/100 \(Conservative\)/);
  assert.match(text, /never grant permissions, change the sandbox or replace required approvals/);
  assert.doesNotMatch(text, /PRIVATE-/);
  // Penguin's own prompt still uses them.
  assert.equal(agentPreferences(agent).instructions, "PRIVATE-CUSTOM-TEXT");
  assert.equal(agentPreferences(agent).workflow, "PRIVATE-WORKFLOW-TEXT");
});

async function desktop(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-preferences-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  await Promise.all([home, workspace, bin].map((directory) => mkdir(directory)));
  const old = { PATH: process.env.PATH, PENGUIN_HOME: process.env.PENGUIN_HOME };
  Object.assign(process.env, { PATH: `${bin}:${old.PATH}`, PENGUIN_HOME: home });
  const { server, url } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const send = async (route, method, data) => {
    const response = await fetch(origin + route, { method, body: JSON.stringify(data),
      headers: { Origin: origin, "Content-Type": "application/json", "X-Penguin-Token": hash.slice(1) } });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text;
  };
  return { root, home, bin, send, settings: (agent) => send("/api/runtime/settings", "PATCH", { agent }) };
}

for (const [runtime, command, script] of [["codex", "codex", "./peer.mjs"], ["antigravity", "agy", "./peer.mjs"],
  ["opencode", "opencode", "./peer.mjs"], ["claude", "claude", "./claude-peer.mjs"], ["muse", "muse", "./peer.mjs"]]) {
  test(`saved autonomy reaches ${runtime} on new and resumed turns without custom text`, async (t) => {
    const { root, bin, send, settings } = await desktop(t);
    const log = join(root, "stdin.log");
    await writeFile(join(bin, command), `#!/bin/sh\nunset NODE_V8_COVERAGE\ntee -a "${log}" | "${process.execPath}" "${peer(script)}" "$@"\n`, { mode: 0o700 });
    let session;
    for (const [autonomy, label, stale] of [[5, "Conservative", /95\/100/], [95, "Autonomous", /5\/100 \(Conservative\)/]]) {
      await writeFile(log, "");
      await settings({ ...FREE_TEXT, autonomy });
      const events = (await send("/api/run", "POST", { runtime, prompt: "hello", ...(session ? { session } : {}) }))
        .trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(events.at(-1).data.code, 0, JSON.stringify(events.slice(-3)));
      session ??= events.find(({ type }) => type === "session").data;
      const received = await readFile(log, "utf8");
      assert.ok(received.includes(`Autonomy ${autonomy}/100 (${label})`), received.slice(-2000));
      assert.doesNotMatch(received, stale);
      assert.doesNotMatch(received, /PRIVATE-/);
    }
  });
}

test("agent settings and theme saves do not overwrite each other", async (t) => {
  const { home, settings } = await desktop(t);
  for (let autonomy = 0; autonomy < 20; autonomy++) {
    await Promise.all([settings({ autonomy }), saveUserTheme(home, `theme-${autonomy}`)]);
    const saved = JSON.parse(await readFile(join(home, "penguin.json"), "utf8"));
    assert.deepEqual([saved.agent.autonomy, saved.ui.theme], [autonomy, `theme-${autonomy}`]);
  }
});
