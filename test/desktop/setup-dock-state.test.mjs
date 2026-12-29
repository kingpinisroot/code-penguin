import assert from "node:assert/strict";
import { test } from "node:test";

import { createRequestDock } from "../../src/desktop/request-dock-state.ts";
import { setupDockOf, setupItem, setupProgress } from "../../src/desktop/setup-dock-state.ts";

const ready = {
  projectId: "proj-1",
  usesProviders: true,
  hasModel: true,
  runtimeReady: true,
  onboarding: null,
};

test("setupProgress reports the first missing step of 3 and its resume state", () => {
  assert.equal(setupProgress(ready), null);

  assert.deepEqual(setupProgress({ ...ready, projectId: null }), {
    needs: "project", step: 1, total: 3, canResume: false,
  });
  assert.deepEqual(setupProgress({ ...ready, usesProviders: true, hasModel: false }), {
    needs: "provider", step: 2, total: 3, canResume: false,
  });
  assert.deepEqual(setupProgress({ ...ready, runtimeReady: false }), {
    needs: "runtime", step: 3, total: 3, canResume: false,
  });

  // The first missing step wins.
  assert.equal(setupProgress({ ...ready, projectId: null, hasModel: false, runtimeReady: false }).needs, "project");
  assert.equal(setupProgress({ ...ready, projectId: null, hasModel: false, runtimeReady: false }).step, 1);
  assert.equal(setupProgress({ ...ready, hasModel: false, runtimeReady: false }).needs, "provider");
  assert.equal(setupProgress({ ...ready, hasModel: false, runtimeReady: false }).step, 2);

  // A Scratchpad project counts as a project, and unknown runtime state is not a missing runtime.
  assert.equal(setupProgress({ ...ready, projectId: "scratch" }), null);
  assert.equal(setupProgress({ ...ready, runtimeReady: null }), null);

  // Without provider profiles the model comes from elsewhere, so a missing model is no provider step.
  assert.equal(setupProgress({ ...ready, usesProviders: false, hasModel: false }), null);
  assert.equal(setupProgress({ ...ready, usesProviders: false, hasModel: false, runtimeReady: false }).needs, "runtime");

  // canResume is true only for a checklist that was dismissed before its end.
  assert.equal(setupProgress({ ...ready, projectId: null, onboarding: { dismissed: true, completedAt: null } }).canResume, true);
  assert.equal(setupProgress({ ...ready, projectId: null, onboarding: { dismissed: true } }).canResume, true);
  assert.equal(setupProgress({ ...ready, projectId: null, onboarding: { dismissed: true, completedAt: "2026-01-01T00:00:00Z" } }).canResume, false);
  assert.equal(setupProgress({ ...ready, projectId: null, onboarding: { dismissed: false, completedAt: null } }).canResume, false);
  assert.equal(setupProgress({ ...ready, projectId: null, onboarding: null }).canResume, false);
});

test("setupDockOf returns only the missing setup need", () => {
  assert.equal(setupDockOf(ready), null);
  assert.deepEqual(setupDockOf({ ...ready, projectId: null }), { needs: "project" });
  assert.deepEqual(setupDockOf({ ...ready, hasModel: false }), { needs: "provider" });
  assert.deepEqual(setupDockOf({ ...ready, runtimeReady: false }), { needs: "runtime" });
  assert.deepEqual(Object.keys(setupDockOf({ ...ready, runtimeReady: false })), ["needs"]);
});

test("setupItem finds the setup item in waiting when trust outranks it in active", () => {
  const dock = createRequestDock({ runId: null, sessionId: null, projectId: "proj-1" });
  assert.equal(setupItem(dock.snapshot()), null);

  dock.setSetup({ needs: "provider" });
  let snapshot = dock.snapshot();
  assert.equal(snapshot.active.kind, "setup");
  assert.deepEqual(setupItem(snapshot), {
    key: "setup", kind: "setup", phase: "open", blocking: false, setup: { needs: "provider" },
  });

  // Trust comes before setup: trust is active, setup moves to waiting and is still found.
  dock.setTrust({ projectId: "proj-1", state: "untrusted" });
  snapshot = dock.snapshot();
  assert.equal(snapshot.active.kind, "trust");
  assert.deepEqual(snapshot.waiting.map(item => item.kind), ["setup"]);
  const found = setupItem(snapshot);
  assert.equal(found.kind, "setup");
  assert.deepEqual(found.setup, { needs: "provider" });

  // A continuation goes before trust and setup; setup stays reachable in waiting.
  dock.showContinuation({ kind: "paused", runtime: "penguin", skippedToolCalls: 0, actions: ["continue", "instruct"] });
  snapshot = dock.snapshot();
  assert.deepEqual([snapshot.active.kind, ...snapshot.waiting.map(item => item.kind)], ["paused", "trust", "setup"]);
  assert.deepEqual(setupItem(snapshot).setup, { needs: "provider" });

  // Clearing setup removes it.
  dock.setSetup(null);
  assert.equal(setupItem(dock.snapshot()), null);

  // A snapshot with only non-setup items returns null.
  assert.equal(setupItem({ owner: { runId: null, sessionId: null, projectId: null },
    active: { key: "trust", kind: "trust", phase: "open", blocking: false, trust: { projectId: "p", state: "untrusted" } },
    activeSince: 1, waiting: [], blocking: 0 }), null);
});
