import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

/** OpenAI-compatible provider; a step may hold its answer until its gate opens. */
async function provider(t) {
  const script = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const step = script.shift() ?? { content: "Done." };
    step.started?.();
    if (step.gate) await step.gate;
    if (response.destroyed) return;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "" }, finish_reason: "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    for (const step of script) step.open?.();
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { script, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function gated() {
  let open;
  let entered;
  const step = {
    gate: new Promise((resolve) => { open = resolve; }),
    entered: new Promise((resolve) => { entered = resolve; }),
  };
  step.started = entered;
  step.open = open;
  return step;
}

function openNdjson(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = new Set();
  let buffer = "";
  let ended = false;
  const done = (async () => {
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          events.push(JSON.parse(line));
          for (const waiter of [...waiters]) waiter();
        }
      }
    } catch {
      // Cancelled or closed by the test.
    } finally {
      ended = true;
      for (const waiter of [...waiters]) waiter();
    }
    return events;
  })();
  const next = (predicate, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error("Timed out waiting for a stream event."));
    }, timeoutMs);
    function check() {
      const found = events.find(predicate);
      if (found) {
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
        return;
      }
      if (ended) {
        clearTimeout(timer);
        waiters.delete(check);
        reject(new Error("Stream ended before the expected event."));
      }
    }
    waiters.add(check);
    check();
  });
  return { events, next, done };
}

async function desktop(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-trust-permissions-")));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(project);
  const previous = process.env.PENGUIN_HOME;
  const previousTrust = process.env.PENGUIN_TRUST_PROJECT;
  process.env.PENGUIN_HOME = home;
  delete process.env.PENGUIN_TRUST_PROJECT;
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl },
  }));
  const { url, server } = await startDesktop({ cwd: project, ...options });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    if (previousTrust === undefined) delete process.env.PENGUIN_TRUST_PROJECT;
    else process.env.PENGUIN_TRUST_PROJECT = previousTrust;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const expect = async (path, method, body, status) => {
    const response = await call(path, method, body);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text;
  };
  return { root, home, project, fake, call, expect };
}

test("trust path validation requires confirmation and rejects unsafe folders", { timeout: 30_000 }, async (t) => {
  const { home, project, expect } = await desktop(t);
  const realProject = await realpath(project);
  const boot = await expect("/api/bootstrap", "GET", undefined, 200);
  assert.equal(boot.trust.workspace, realProject);
  assert.equal(boot.trust.trusted, false);
  assert.equal(boot.trust.source, null);
  assert.equal(boot.trust.environment, false);
  assert.equal(boot.trust.canRevoke, false);
  assert.equal(boot.trust.projectId, boot.projectId);
  assert.deepEqual(boot.trust.trustedFolders, []);
  assert.deepEqual(boot.trust.projectSettings, { present: false, requiresTrust: [] });
  assert.ok(boot.trust.unlocks.includes("hooks"));
  assert.equal(boot.trustProject, false);

  const view = await expect("/api/trust", "GET", undefined, 200);
  assert.deepEqual(view, boot.trust);
  assert.deepEqual(await expect(`/api/trust?projectId=${encodeURIComponent(boot.projectId)}`, "GET", undefined, 200), boot.trust);
  assert.deepEqual(await expect(`/api/trust?path=${encodeURIComponent(project)}`, "GET", undefined, 200), boot.trust);
  assert.equal((await expect("/api/trust?path=relative/folder", "GET", undefined, 400)).code, "invalid_path");

  assert.equal((await expect("/api/trust", "PATCH", { path: project }, 400)).code, "invalid_trust");
  assert.equal((await expect("/api/trust", "PATCH", { path: project, trusted: "yes", confirm: true }, 400)).code, "invalid_trust");
  assert.equal((await expect("/api/trust", "PATCH", { trusted: true, confirm: true }, 400)).code, "invalid_trust");
  assert.equal((await expect("/api/trust", "PATCH", { path: project, projectId: boot.projectId, trusted: true, confirm: true }, 400)).code, "invalid_trust");
  const unconfirmed = await expect("/api/trust", "PATCH", { path: project, trusted: true }, 400);
  assert.equal(unconfirmed.code, "trust_unconfirmed");

  const note = join(project, "note.txt");
  await writeFile(note, "hello");
  const badPaths = [
    "relative/folder",
    `${project}/../project`,
    "/",
    homedir(),
    dirname(homedir()),
    tmpdir(),
    note,
    join(project, "missing-folder"),
    `${project}\0suffix`,
  ];
  for (const path of badPaths) {
    const response = await expect("/api/trust", "PATCH", { path, trusted: true, confirm: true }, 400);
    assert.equal(response.code, "invalid_path", JSON.stringify(path));
  }
  // None of the rejected requests created a trust list or granted trust.
  await assert.rejects(stat(join(home, "trusted-projects.json")), { code: "ENOENT" });
  assert.equal((await expect("/api/trust", "GET", undefined, 200)).trusted, false);
  // The workspace lies inside the OS temp directory and can still be trusted.
  const insideTemp = await expect("/api/trust", "PATCH", { path: project, trusted: true, confirm: true }, 200);
  assert.equal(insideTemp.trusted, true);
  assert.equal(insideTemp.folder, realProject);
});

test("trust endpoints grant, match parent folders, persist privately and revoke", { timeout: 30_000 }, async (t) => {
  const { home, project, expect } = await desktop(t);
  const realProject = await realpath(project);
  const boot = await expect("/api/bootstrap", "GET", undefined, 200);

  const granted = await expect("/api/trust", "PATCH", { path: project, trusted: true, confirm: true }, 200);
  assert.equal(granted.trusted, true);
  assert.equal(granted.source, "folder");
  assert.equal(granted.folder, realProject);
  assert.equal(granted.workspace, realProject);
  assert.equal(granted.environment, false);
  assert.equal(granted.canRevoke, true);
  assert.equal(granted.changed, true);
  assert.equal(granted.appliesFrom, "next_run");
  assert.equal(granted.activeRuns, 0);
  assert.equal(granted.projectId, boot.projectId);
  assert.equal(granted.trustedFolders.length, 1);
  assert.equal(granted.trustedFolders[0].path, realProject);
  assert.equal(typeof granted.trustedFolders[0].trustedAt, "string");
  assert.deepEqual(granted.trustedFolders[0].projectIds, [boot.projectId]);

  const file = join(home, "trusted-projects.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.folders.map(({ path }) => path), [realProject]);

  const bootAfter = await expect("/api/bootstrap", "GET", undefined, 200);
  assert.equal(bootAfter.trust.trusted, true);
  assert.equal(bootAfter.trust.source, "folder");
  assert.equal(bootAfter.trustProject, true);

  const duplicate = await expect("/api/trust", "PATCH", { path: project, trusted: true, confirm: true }, 200);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.trusted, true);

  const nested = join(project, "nested");
  await mkdir(nested);
  const nestedView = await expect(`/api/trust?path=${encodeURIComponent(nested)}`, "GET", undefined, 200);
  assert.equal(nestedView.trusted, true);
  assert.equal(nestedView.source, "parent");
  assert.equal(nestedView.folder, realProject);
  assert.equal(nestedView.canRevoke, true);

  const revoked = await expect("/api/trust", "PATCH", { path: project, trusted: false }, 200);
  assert.equal(revoked.trusted, false);
  assert.equal(revoked.source, null);
  assert.equal(revoked.folder, null);
  assert.equal(revoked.changed, true);
  assert.deepEqual(revoked.trustedFolders, []);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).folders, []);
  const revokedAgain = await expect("/api/trust", "PATCH", { path: project, trusted: false }, 200);
  assert.equal(revokedAgain.changed, false);
  const bootRevoked = await expect("/api/bootstrap", "GET", undefined, 200);
  assert.equal(bootRevoked.trust.trusted, false);
  assert.equal(bootRevoked.trustProject, false);
});

test("permissions endpoint reports its shape and session permission changes require confirmation and an idle chat", { timeout: 30_000 }, async (t) => {
  const { project, fake, expect, call } = await desktop(t);
  const boot = await expect("/api/bootstrap", "GET", undefined, 200);
  const projectId = boot.projectId;
  const view = await expect(`/api/permissions?projectId=${encodeURIComponent(projectId)}`, "GET", undefined, 200);
  assert.deepEqual(Object.keys(view).sort(), [
    "activeRunId", "approvals", "canChange", "defaultPreset", "effective", "preset", "presetSource",
    "presets", "projectId", "rules", "sandbox", "sessionId", "trust", "workspace",
  ].sort());
  assert.equal(view.sessionId, null);
  assert.equal(view.projectId, projectId);
  assert.equal(view.workspace, project);
  assert.equal(view.preset, "custom");
  assert.equal(view.presetSource, "default");
  assert.equal(view.defaultPreset, "custom");
  assert.deepEqual(view.effective, {
    policy: "workspace-write", approval: "default", shell: "workspace-write", isFullAccess: false,
  });
  assert.deepEqual(view.approvals, { mode: "default", prompts: "ask", rememberScope: "run", timeoutMs: 300_000 });
  assert.equal(view.sandbox.mode, "workspace-write");
  assert.equal(typeof view.sandbox.effectiveMode, "string");
  assert.equal(view.sandbox.network, "host");
  assert.equal(typeof view.sandbox.effectiveNetwork, "string");
  assert.equal(view.sandbox.allowExternalMcp, true);
  assert.equal(view.sandbox.externalMcpEnabled, true);
  assert.ok(Array.isArray(view.sandbox.denyPaths));
  assert.ok(view.sandbox.enforcement && typeof view.sandbox.enforcement === "object");
  assert.deepEqual(view.rules, { default: "ask", rules: [] });
  assert.deepEqual(view.presets.map(({ id }) => id), ["read-only", "workspace-write", "full-access", "custom"]);
  assert.equal(view.presets.find(({ id }) => id === "full-access").requiresConfirmation, true);
  assert.equal(view.presets.find(({ id }) => id === "full-access").isFullAccess, true);
  assert.equal(view.presets.find(({ id }) => id === "workspace-write").requiresConfirmation, false);
  assert.deepEqual(view.trust, { trusted: false, source: null });
  assert.equal(view.activeRunId, null);
  assert.equal(view.canChange, true);

  const created = await expect("/api/sessions", "POST", { title: "Permissions", projectId }, 201);
  const sessionId = created.id;
  const sessionView = await expect(`/api/permissions?session=${encodeURIComponent(sessionId)}`, "GET", undefined, 200);
  assert.equal(sessionView.sessionId, sessionId);
  assert.equal(sessionView.preset, "custom");
  assert.equal(sessionView.presetSource, "default");
  assert.equal(sessionView.activeRunId, null);
  assert.equal(sessionView.canChange, true);

  const workspaceWrite = await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "workspace-write" }, 200);
  assert.equal(workspaceWrite.preset, "workspace-write");
  assert.equal(workspaceWrite.permissions.preset, "workspace-write");
  assert.equal(workspaceWrite.permissions.presetSource, "session");
  assert.deepEqual(workspaceWrite.permissions.effective, {
    policy: "workspace-write", approval: "bypass", shell: "workspace-write", isFullAccess: false,
  });
  assert.equal(workspaceWrite.permissions.approvals.prompts, "never");

  const unconfirmed = await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "full-access" }, 400);
  assert.equal(unconfirmed.code, "full_access_unconfirmed");
  const full = await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "full-access", confirmFullAccess: true }, 200);
  assert.equal(full.preset, "full-access");
  assert.equal(full.permissions.preset, "full-access");
  assert.equal(full.permissions.presetSource, "session");
  assert.deepEqual(full.permissions.effective, {
    policy: "full-access", approval: "bypass", shell: "off", isFullAccess: true,
  });
  assert.equal(full.permissions.presets.find(({ id }) => id === "full-access").requiresConfirmation, false);
  // Staying on Full Access needs no new confirmation.
  await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "full-access" }, 200);
  const readOnly = await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "read-only" }, 200);
  assert.deepEqual(readOnly.permissions.effective, {
    policy: "read-only", approval: "bypass", shell: "read-only", isFullAccess: false,
  });
  await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "workspace-write" }, 200);
  await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "nope" }, 400);

  // A busy conversation cannot change its preset.
  const step = gated();
  fake.script.push({ ...step, content: "Done." });
  const response = await call("/api/run", "POST", { prompt: "hold", session: sessionId, projectId });
  assert.equal(response.status, 200);
  const stream = openNdjson(response);
  const started = await stream.next((event) => event.type === "started");
  await step.entered;
  const busyView = await expect(`/api/permissions?session=${encodeURIComponent(sessionId)}`, "GET", undefined, 200);
  assert.equal(busyView.activeRunId, started.data.id);
  assert.equal(busyView.canChange, false);
  const busy = await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "read-only" }, 409);
  assert.equal(busy.code, "session_busy");
  assert.equal(busy.details.runId, started.data.id);
  const busyConfirmed = await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "full-access", confirmFullAccess: true }, 409);
  assert.equal(busyConfirmed.code, "session_busy");
  const unchanged = await expect(`/api/sessions/${sessionId}`, "GET", undefined, 200);
  assert.equal(unchanged.settings.permissionPreset, "workspace-write");

  step.open();
  const events = await stream.done;
  assert.deepEqual(events.find((event) => event.type === "finished").data, { code: 0, stopped: false });
  const idleView = await expect(`/api/permissions?session=${encodeURIComponent(sessionId)}`, "GET", undefined, 200);
  assert.equal(idleView.activeRunId, null);
  assert.equal(idleView.canChange, true);
  await expect(`/api/sessions/${sessionId}/permission`, "PATCH", { preset: "read-only" }, 200);
});
