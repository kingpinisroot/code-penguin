import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../../src/cli.ts";
import { createSessionActions } from "../../src/application/sessionActions.ts";
import { claimSessionRun } from "../../src/application/sessionRunLease.ts";
import { loadConfig, saveUserConfig } from "../../src/config/index.ts";
import { appendSessionEvent, chatSettings, createSession, listSessions, loadSession, sessionHistoryActions } from "../../src/sessions/index.ts";
import { killableServerEnv } from "../fixtures/childProcess.mjs";

async function fixture(t, invokeMain = async () => assert.fail("unexpected runtime call")) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-actions-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const penguinHome = path.join(root, "home");
  const cwd = path.join(root, "project");
  await fs.mkdir(cwd);
  const actions = createSessionActions({ penguinHome, cwd, env: {}, invokeMain });
  return { penguinHome, cwd, actions };
}

test("undo and redo persist complete conversation turns and keep later settings", async (t) => {
  const { penguinHome, cwd, actions } = await fixture(t);
  const session = await createSession({ penguinHome, workspace: cwd, model: "mock" });
  const id = session.id;
  const load = () => loadSession({ penguinHome, id });
  const execute = (type, args) => actions.execute(type, { sessionId: id, args });
  for (const [type, content] of [["user", "First"], ["assistant", "First reply"], ["user", "Second"],
    ["assistant", "Second reply"], ["tool", "Second tool"]]) await appendSessionEvent(session, { type, role: type, content });
  assert.equal((await execute("sessionUndo")).prompt, "Second");
  let reopened = await load();
  assert.deepEqual(reopened.messages.map((item) => item.content), ["First", "First reply"]);
  assert.deepEqual(sessionHistoryActions(reopened.events), { canUndo: true, canRedo: true });
  assert.equal((await listSessions({ penguinHome }))[0].messageCount, 2);
  await execute("sessionCompact");
  await execute("sessionUndo");
  assert.equal((await load()).messages.length, 0);
  await execute("sessionRedo");
  await execute("sessionRedo");
  reopened = await load();
  assert.equal(chatSettings(reopened.events).compact, true);
  assert.equal(reopened.messages.length, 5);
  assert.equal((await listSessions({ penguinHome }))[0].messageCount, 5);
  await assert.rejects(execute("sessionRedo"), /no conversation turn/);
  await execute("sessionUndo");
  await appendSessionEvent(await load(), { type: "user", role: "user", content: "Replacement" });
  reopened = await load();
  assert.deepEqual(reopened.messages.map((item) => item.content), ["First", "First reply", "Replacement"]);
  assert.equal(sessionHistoryActions(reopened.events).canRedo, false);
  const exportResult = await execute("sessionExport", "transcript.md");
  const markdown = await fs.readFile(exportResult.file, "utf8");
  assert.match(markdown, /Replacement/);
  assert.doesNotMatch(markdown, /Second/);
  await assert.rejects(execute("sessionExport", "transcript.md"), /already exists/);
  // A new folder is created, and repeated exports without a name never collide.
  assert.match((await execute("sessionExport", "exports/chat.md")).file, /exports\/chat\.md$/);
  const first = await execute("sessionExport", "");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.notEqual((await execute("sessionExport", "")).file, first.file);
  assert.match((await execute("sessionUsage")).message, /3 messages/);

  const competingRun = await claimSessionRun(penguinHome, id, "competing");
  assert.ok(competingRun.acquired);
  try { await assert.rejects(execute("sessionUndo"), /active run/); }
  finally { await competingRun.release(); }
});

test("runtime controls read shared settings and surface diagnostics from the real command path", async (t) => {
  let invoked;
  const { penguinHome, cwd, actions } = await fixture(t, async (options) => {
    invoked = options;
    options.stderr.write("MCP unavailable: fixture server refused the connection\n");
    return 1;
  });
  await saveUserConfig(penguinHome, { version: 1, mcpServers: { fixture: { transport: "stdio", command: "fixture" } } });
  assert.deepEqual((await actions.execute("mcp", {})).servers, [{ name: "fixture", transport: "stdio", disabled: false }]);
  await assert.rejects(actions.execute("mcp", { args: "test fixture" }), /server refused the connection/);
  assert.deepEqual(invoked.argv, ["mcp", "test", "--", "fixture"]);
  await assert.rejects(actions.execute("mcp", { args: "test missing" }), /Unknown MCP server/);
  await assert.rejects(actions.execute("permissions", { args: "invalid" }), /Use \/permissions/);
  assert.equal((await actions.execute("permissions", { args: "plan" })).mode, "plan");
  assert.equal((await loadConfig({ penguinHome, workspace: cwd, env: {} })).permissions.mode, "plan");
  assert.ok((await actions.execute("agents", {})).agents.some(({ name }) => name === "explore"));
  assert.match((await actions.execute("status", {})).message, /Permissions: plan/);
  assert.equal((await actions.execute("settings", {})).configPath, path.join(penguinHome, "penguin.json"));
});

test("the MCP command probes a configured server and reports its real tool inventory", async (t) => {
  const { penguinHome, actions } = await fixture(t, main);
  await saveUserConfig(penguinHome, {
    version: 1,
    sandbox: { mode: "off" },
    mcpServers: { fixture: { transport: "stdio", command: process.execPath, env: killableServerEnv,
      args: [fileURLToPath(new URL("../mcp/fakeServer.mjs", import.meta.url))] } },
  });
  const { message } = await actions.execute("mcp", { args: "test fixture" });
  assert.match(message, /connected: fixture/);
  assert.match(message, /mcp__fixture__echo/);
});
