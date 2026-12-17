import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import {
  ONBOARDING_STEPS, UI_STATE_LIMITS, applyOnboardingPatch, onboardingProgress,
} from "../../src/desktop/ui-state.ts";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

async function fixture(t, preferences) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-onboarding-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const { url, server } = await startDesktop({ cwd: workspace, ...(preferences ? { preferences } : {}) });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  async function request(path, method = "GET", body, expected = 200) {
    const response = await fetch(origin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  }
  return {
    root, home, workspace,
    get: (path, expected = 200) => request(path, "GET", undefined, expected),
    patch: (path, body, expected = 200) => request(path, "PATCH", body, expected),
    put: (path, body, expected = 200) => request(path, "PUT", body, expected),
  };
}

const badPATCH = (parameter) => (error) => error.status === 400 && error.code === "invalid_parameter" &&
  (parameter === undefined || error.details?.parameter === parameter);

test("onboarding GET and PATCH cover steps, dismissal and completion semantics", { timeout: 30_000 }, async (t) => {
  const { home, get, patch } = await fixture(t);
  const initial = await get("/api/onboarding");
  assert.deepEqual(initial, {
    completedSteps: [], dismissed: false, steps: [...ONBOARDING_STEPS],
  });
  assert.equal("completedAt" in initial, false);
  assert.equal("updatedAt" in initial, false);

  const added = await patch("/api/onboarding", { addSteps: ["project", "model", "project"], dismissed: true });
  assert.deepEqual(added.completedSteps, ["project", "model"]);
  assert.equal(added.dismissed, true);
  assert.deepEqual(added.steps, [...ONBOARDING_STEPS]);
  assert.match(added.updatedAt, ISO_TIME);
  assert.equal("completedAt" in added, false);
  assert.deepEqual(await get("/api/onboarding"), added);

  const ignored = await patch("/api/onboarding", { addSteps: ["project"], unknownField: "ignored" });
  assert.deepEqual(ignored.completedSteps, ["project", "model"]);
  assert.equal("unknownField" in ignored, false);
  assert.equal(ignored.dismissed, true);
  assert.ok(ignored.updatedAt >= added.updatedAt);

  const replaced = await patch("/api/onboarding", { completedSteps: ["trust", "permissions", "trust"] });
  assert.deepEqual(replaced.completedSteps, ["trust", "permissions"]);
  assert.equal(replaced.dismissed, true);

  const edited = await patch("/api/onboarding", { removeSteps: ["trust"], addSteps: ["custom-step"] });
  assert.deepEqual(edited.completedSteps, ["permissions", "custom-step"]);
  assert.deepEqual(edited.steps, [...ONBOARDING_STEPS]);

  const empty = await patch("/api/onboarding", { completedSteps: [], dismissed: false });
  assert.deepEqual(empty.completedSteps, []);
  assert.equal(empty.dismissed, false);

  const completed = await patch("/api/onboarding", { completed: true });
  assert.match(completed.completedAt, ISO_TIME);
  assert.equal(completed.completedAt, completed.updatedAt);
  const repeated = await patch("/api/onboarding", { completed: true, dismissed: true });
  assert.equal(repeated.completedAt, completed.completedAt);
  assert.equal(repeated.dismissed, true);
  const untouched = await patch("/api/onboarding", { dismissed: false });
  assert.equal(untouched.completedAt, completed.completedAt);
  const cleared = await patch("/api/onboarding", { completed: false });
  assert.equal("completedAt" in cleared, false);
  assert.equal("completedAt" in (await get("/api/onboarding")), false);

  const file = join(home, "desktop-ui-state.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.onboarding.completedSteps, cleared.completedSteps);
  assert.equal(stored.onboarding.dismissed, false);
  assert.match(stored.onboarding.updatedAt, ISO_TIME);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("onboarding PATCH rejects invalid fields and step-ID bounds without persisting", { timeout: 30_000 }, async (t) => {
  const { get, patch } = await fixture(t);
  const cases = [
    [{ completedSteps: "project" }, "completedSteps"],
    [{ completedSteps: Array.from({ length: UI_STATE_LIMITS.steps + 1 }, (_, index) => `step-${index}`) }, "completedSteps"],
    [{ completedSteps: ["Project"] }, "completedSteps"],
    [{ completedSteps: ["1project"] }, "completedSteps"],
    [{ completedSteps: ["first_message"] }, "completedSteps"],
    [{ completedSteps: ["a".repeat(49)] }, "completedSteps"],
    [{ completedSteps: [""] }, "completedSteps"],
    [{ completedSteps: [42] }, "completedSteps"],
    [{ addSteps: "project" }, "addSteps"],
    [{ addSteps: Array.from({ length: UI_STATE_LIMITS.steps + 1 }, (_, index) => `step-${index}`) }, "addSteps"],
    [{ addSteps: ["Bad"] }, "addSteps"],
    [{ removeSteps: "project" }, "removeSteps"],
    [{ removeSteps: ["Bad"] }, "removeSteps"],
    [{ dismissed: "yes" }, "dismissed"],
    [{ completed: 1 }, "completed"],
  ];
  for (const [body, parameter] of cases) {
    const response = await patch("/api/onboarding", body, 400);
    assert.equal(response.code, "invalid_parameter", JSON.stringify(body));
    assert.equal(response.details?.parameter, parameter, JSON.stringify(body));
  }
  const arrayBody = await patch("/api/onboarding", [], 400);
  assert.equal(arrayBody.code, undefined);
  assert.deepEqual(await get("/api/onboarding"), {
    completedSteps: [], dismissed: false, steps: [...ONBOARDING_STEPS],
  });

  const maxSteps = Array.from({ length: UI_STATE_LIMITS.steps }, (_, index) => `step-${index}`);
  const full = await patch("/api/onboarding", { completedSteps: maxSteps });
  assert.equal(full.completedSteps.length, UI_STATE_LIMITS.steps);
  assert.deepEqual(full.completedSteps, maxSteps);
  // Adding an already-completed step at the limit is fine; one new step overflows.
  assert.equal((await patch("/api/onboarding", { addSteps: ["step-0"] })).completedSteps.length, UI_STATE_LIMITS.steps);
  const overflow = await patch("/api/onboarding", { addSteps: ["step-new"] }, 400);
  assert.equal(overflow.code, "invalid_parameter");
  assert.equal(overflow.details?.parameter, "completedSteps");
  assert.deepEqual((await get("/api/onboarding")).completedSteps, maxSteps);
  const removed = await patch("/api/onboarding", { removeSteps: ["step-0"], addSteps: ["step-new"] });
  assert.equal(removed.completedSteps.length, UI_STATE_LIMITS.steps);
  assert.ok(removed.completedSteps.includes("step-new"));
  assert.ok(!removed.completedSteps.includes("step-0"));
});

test("applyOnboardingPatch uses server time and records completedAt once", () => {
  const first = new Date("2026-01-01T00:00:00.000Z");
  const second = new Date("2026-01-02T03:04:05.000Z");
  const started = applyOnboardingPatch({ completedSteps: [], dismissed: false }, {
    addSteps: ["project", "project", "model"], dismissed: true, completed: true,
  }, first);
  assert.deepEqual(started, {
    completedSteps: ["project", "model"], dismissed: true,
    completedAt: first.toISOString(), updatedAt: first.toISOString(),
  });
  const repeated = applyOnboardingPatch(started, { completed: true }, second);
  assert.equal(repeated.completedAt, first.toISOString());
  assert.equal(repeated.updatedAt, second.toISOString());
  assert.equal(repeated.dismissed, true);
  const cleared = applyOnboardingPatch(repeated, { completed: false, completedSteps: [] }, second);
  assert.equal("completedAt" in cleared, false);
  assert.deepEqual(cleared.completedSteps, []);
  const removed = applyOnboardingPatch(started, { removeSteps: ["project"] }, second);
  assert.deepEqual(removed.completedSteps, ["model"]);
  assert.equal(removed.completedAt, first.toISOString());

  const tooMany = Array.from({ length: UI_STATE_LIMITS.steps }, (_, index) => `step-${index}`);
  assert.throws(() => applyOnboardingPatch({ completedSteps: tooMany, dismissed: false }, { addSteps: ["extra"] }, first),
    badPATCH("completedSteps"));
  assert.throws(() => applyOnboardingPatch({ completedSteps: [], dismissed: false }, { dismissed: "yes" }, first),
    badPATCH("dismissed"));
  assert.throws(() => applyOnboardingPatch({ completedSteps: [], dismissed: false }, { completed: "yes" }, first),
    badPATCH("completed"));
  assert.throws(() => applyOnboardingPatch({ completedSteps: [], dismissed: false },
    { addSteps: ["UPPER"] }, first), badPATCH("addSteps"));
});

test("onboarding reads an empty checklist from a damaged state file and repairs it on PATCH", { timeout: 30_000 }, async (t) => {
  const { home, get, patch } = await fixture(t);
  const file = join(home, "desktop-ui-state.json");
  await writeFile(file, "{damaged");
  assert.deepEqual(await get("/api/onboarding"), {
    completedSteps: [], dismissed: false, steps: [...ONBOARDING_STEPS],
  });
  const repaired = await patch("/api/onboarding", { addSteps: ["project"], dismissed: true });
  assert.deepEqual(repaired.completedSteps, ["project"]);
  assert.equal(repaired.dismissed, true);
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(stored.onboarding.completedSteps, ["project"]);
  assert.equal(stored.onboarding.dismissed, true);
  assert.deepEqual((await get("/api/onboarding")).completedSteps, ["project"]);
});

test("bootstrap includes viewState and onboarding, and viewState is null without a project", { timeout: 30_000 }, async (t) => {
  const { get, patch, put } = await fixture(t);
  const boot = await get("/api/bootstrap");
  assert.equal(boot.viewState.projectId, boot.projectId);
  assert.deepEqual({
    view: boot.viewState.view, chatId: boot.viewState.chatId, settingsSection: boot.viewState.settingsSection,
    workbenchTab: boot.viewState.workbenchTab, filePath: boot.viewState.filePath, updatedAt: boot.viewState.updatedAt,
  }, { view: null, chatId: null, settingsSection: null, workbenchTab: null, filePath: null, updatedAt: null });
  assert.deepEqual(boot.onboarding, { completedSteps: [], dismissed: false, steps: [...ONBOARDING_STEPS] });

  const saved = await put("/api/view-state", { projectId: boot.projectId, view: "chat", chatId: "chat-1" });
  const onboarded = await patch("/api/onboarding", { addSteps: ["project"], dismissed: true });
  const updated = await get("/api/bootstrap");
  assert.deepEqual(updated.viewState, { ...saved });
  assert.deepEqual(updated.viewState, {
    projectId: boot.projectId, view: "chat", chatId: "chat-1",
    settingsSection: null, workbenchTab: null, filePath: null, updatedAt: saved.updatedAt,
  });
  assert.deepEqual(updated.onboarding, onboarded);
  assert.deepEqual(updated.onboarding.steps, [...ONBOARDING_STEPS]);

  // A profile without a selected project has no view state but still onboards.
  const empty = await fixture(t, {
    get: () => ({ projects: [] }),
    save: async () => {},
    key: async () => undefined,
    keyStorage: () => true,
    mcpAuthToken: async () => undefined,
  });
  const emptyBoot = await empty.get("/api/bootstrap");
  assert.equal(emptyBoot.viewState, null);
  assert.deepEqual(emptyBoot.onboarding, { completedSteps: [], dismissed: false, steps: [...ONBOARDING_STEPS] });
});

test("onboardingProgress merges detected signals with stored steps and keeps completion and firstRun explicit", () => {
  const empty = { completedSteps: [], dismissed: false };
  assert.deepEqual(onboardingProgress(empty, {}, { projectChosen: true }), {
    detectedSteps: [], effectiveSteps: [], remainingSteps: [...ONBOARDING_STEPS], complete: false, firstRun: false,
  });

  const partial = onboardingProgress(
    { completedSteps: ["trust", "custom"], dismissed: false },
    { model: true, project: true, trust: true, permissions: false },
    { projectChosen: true },
  );
  assert.deepEqual(partial, {
    detectedSteps: ["project", "model", "trust"],
    effectiveSteps: ["trust", "custom", "project", "model"],
    remainingSteps: ["permissions", "first-message"],
    complete: false,
    firstRun: false,
  });

  const allDetected = onboardingProgress(empty, Object.fromEntries(ONBOARDING_STEPS.map((step) => [step, true])),
    { projectChosen: true });
  assert.deepEqual(allDetected.detectedSteps, [...ONBOARDING_STEPS]);
  assert.deepEqual(allDetected.effectiveSteps, [...ONBOARDING_STEPS]);
  assert.deepEqual(allDetected.remainingSteps, []);
  assert.equal(allDetected.complete, true);
  assert.equal(allDetected.firstRun, false);

  // A recognized model step alone is not completion, and no chosen project keeps firstRun true.
  const firstRun = onboardingProgress(empty, { model: true, project: false }, { projectChosen: false });
  assert.deepEqual(firstRun, {
    detectedSteps: ["model"], effectiveSteps: ["model"],
    remainingSteps: ["project", "trust", "permissions", "first-message"],
    complete: false, firstRun: true,
  });

  // Completed or dismissed always suppresses firstRun.
  const dismissed = onboardingProgress({ completedSteps: [], dismissed: true }, {}, { projectChosen: false });
  assert.deepEqual([dismissed.firstRun, dismissed.complete], [false, false]);
  const completed = onboardingProgress({ completedSteps: [], dismissed: false, completedAt: "2026-01-01T00:00:00.000Z" },
    {}, { projectChosen: false });
  assert.deepEqual([completed.firstRun, completed.complete], [false, true]);
});

function probePreferences(initial = {}) {
  const state = structuredClone(initial);
  return {
    state,
    preferences: {
      get: () => structuredClone(state),
      save: async () => {},
      key: async () => undefined,
      keyStorage: () => true,
      mcpAuthToken: async () => undefined,
    },
  };
}

async function desktopFixture(t, {
  preferences,
  cwd,
  scratchWorkspace,
  trustProject,
  config,
  env,
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-onboarding-detect-")));
  const home = join(root, "home");
  const scratch = join(root, "scratch");
  const workspace = join(root, "workspace");
  const chosen = join(root, "chosen");
  await Promise.all([mkdir(home), mkdir(scratch), mkdir(workspace), mkdir(chosen)]);
  const names = ["PENGUIN_HOME", "PENGUIN_API_KEY", "PENGUIN_TRUST_PROJECT"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.PENGUIN_HOME = home;
  delete process.env.PENGUIN_API_KEY;
  delete process.env.PENGUIN_TRUST_PROJECT;
  for (const [name, value] of Object.entries(env ?? {})) process.env[name] = value;
  if (config) await writeFile(join(home, "penguin.json"), JSON.stringify(config));
  const resolved = typeof preferences === "function"
    ? preferences({ root, home, scratch, workspace, chosen }) : preferences;
  const { url, server } = await startDesktop({
    cwd: cwd ?? scratch,
    scratchWorkspace: scratchWorkspace ?? scratch,
    ...(resolved ? { preferences: resolved } : {}),
    ...(trustProject ? { trustProject } : {}),
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  async function request(path, method = "GET", body, expected = 200) {
    const response = await fetch(origin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  }
  return {
    root, home, scratch, workspace, chosen,
    get: (path, expected = 200) => request(path, "GET", undefined, expected),
    patch: (path, body, expected = 200) => request(path, "PATCH", body, expected),
  };
}

test("bootstrap firstRun and scratch flags transition with projects, dismissal and completion", { timeout: 30_000 }, async (t) => {
  let store;
  const { chosen, get, patch } = await desktopFixture(t, {
    preferences: (dirs) => {
      store = probePreferences({
        activeProjectId: "scratch",
        projects: [{ id: "scratch", name: "Scratch", workspace: dirs.scratch, sources: [] }],
      });
      return store.preferences;
    },
  });
  const all = [...ONBOARDING_STEPS];
  let boot = await get("/api/bootstrap");
  assert.equal(boot.firstRun, true);
  assert.equal(boot.projects.length, 1);
  assert.equal(boot.projects[0].scratch, true);
  assert.deepEqual(boot.onboardingProgress, {
    detectedSteps: [], effectiveSteps: [], remainingSteps: all, complete: false, firstRun: true,
  });
  assert.deepEqual(boot.onboarding, { completedSteps: [], dismissed: false, steps: all });

  // Without ?detect=1 the response keeps the stored checklist shape only.
  const plain = await get("/api/onboarding");
  assert.deepEqual(plain, { completedSteps: [], dismissed: false, steps: all });
  for (const key of ["detectedSteps", "effectiveSteps", "remainingSteps", "complete", "firstRun"]) {
    assert.equal(key in plain, false, key);
  }
  const detected = await get("/api/onboarding?detect=1");
  assert.deepEqual(detected, {
    completedSteps: [], dismissed: false, steps: all,
    detectedSteps: [], effectiveSteps: [], remainingSteps: all, complete: false, firstRun: true,
  });

  const dismissed = await patch("/api/onboarding", { dismissed: true });
  assert.equal("firstRun" in dismissed, false);
  assert.equal("detectedSteps" in dismissed, false);
  boot = await get("/api/bootstrap");
  assert.equal(boot.firstRun, false);
  assert.equal(boot.onboardingProgress.firstRun, false);
  assert.equal(boot.onboardingProgress.complete, false);
  const dismissedDetect = await get("/api/onboarding?detect=1");
  assert.equal(dismissedDetect.firstRun, false);
  assert.deepEqual(dismissedDetect.detectedSteps, []);

  await patch("/api/onboarding", { dismissed: false });
  assert.equal((await get("/api/bootstrap")).firstRun, true);

  const completed = await patch("/api/onboarding?detect=1", { completed: true });
  assert.match(completed.completedAt, ISO_TIME);
  assert.equal(completed.complete, true);
  assert.equal(completed.firstRun, false);
  boot = await get("/api/bootstrap");
  assert.equal(boot.firstRun, false);
  assert.equal(boot.onboardingProgress.complete, true);
  assert.equal(boot.onboardingProgress.firstRun, false);

  await patch("/api/onboarding", { completed: false });
  boot = await get("/api/bootstrap");
  assert.equal(boot.firstRun, true);
  assert.equal(boot.onboardingProgress.complete, false);

  // A non-scratch project counts as chosen; only the scratch entry is flagged.
  store.state.projects.push({ id: "chosen", name: "Chosen", workspace: chosen, sources: [] });
  boot = await get("/api/bootstrap");
  assert.equal(boot.firstRun, false);
  const byId = Object.fromEntries(boot.projects.map((project) => [project.id, project]));
  assert.equal(byId.scratch.scratch, true);
  assert.equal("scratch" in byId.chosen, false);
  assert.deepEqual(boot.onboardingProgress.detectedSteps, ["project"]);
  assert.deepEqual(boot.onboardingProgress.effectiveSteps, ["project"]);
  assert.deepEqual(boot.onboardingProgress.remainingSteps, all.slice(1));
  assert.equal(boot.onboardingProgress.firstRun, false);

  // Removing the chosen project returns to first-run state; no project at all also counts.
  store.state.projects = store.state.projects.filter(({ id }) => id !== "chosen");
  assert.equal((await get("/api/bootstrap")).firstRun, true);
  store.state.projects = [];
  delete store.state.activeProjectId;
  boot = await get("/api/bootstrap");
  assert.equal(boot.firstRun, true);
  assert.equal(boot.onboardingProgress.firstRun, true);
  assert.deepEqual(boot.onboardingProgress.detectedSteps, []);
});

test("onboarding ?detect=1 detects each step from real state and cannot hide detected steps", { timeout: 30_000 }, async (t) => {
  let store;
  const { home, get, patch } = await desktopFixture(t, {
    preferences: (dirs) => {
      store = probePreferences({
        activeProjectId: "scratch",
        projects: [
          { id: "scratch", name: "Scratch", workspace: dirs.scratch, sources: [] },
          { id: "chosen", name: "Chosen", workspace: dirs.chosen, sources: [] },
        ],
      });
      return store.preferences;
    },
  });
  const progress = () => get("/api/onboarding?detect=1");
  let state = await progress();
  assert.deepEqual(state.detectedSteps, ["project"]);
  assert.deepEqual(state.remainingSteps, ["model", "trust", "permissions", "first-message"]);
  assert.equal(state.firstRun, false);

  // trust: a trusted scratch workspace does not count; a trusted active chosen project does.
  await patch("/api/trust", { projectId: "scratch", trusted: true, confirm: true });
  state = await progress();
  assert.equal(state.detectedSteps.includes("trust"), false);
  store.state.activeProjectId = "chosen";
  state = await progress();
  assert.equal(state.detectedSteps.includes("trust"), false, "the chosen project is untrusted");
  await patch("/api/trust", { projectId: "chosen", trusted: true, confirm: true });
  state = await progress();
  assert.ok(state.detectedSteps.includes("trust"));

  // permissions: an explicit preset or permission mode.
  store.state.defaults = { permissionPreset: "workspace-write" };
  assert.ok((await progress()).detectedSteps.includes("permissions"));
  store.state.defaults = { permission: "plan" };
  assert.ok((await progress()).detectedSteps.includes("permissions"));
  store.state.defaults = {};
  assert.equal((await progress()).detectedSteps.includes("permissions"), false);

  // model: a usable configured model via its API key env...
  process.env.PENGUIN_API_KEY = "fixture-onboarding-key";
  assert.ok((await progress()).detectedSteps.includes("model"));
  delete process.env.PENGUIN_API_KEY;
  assert.equal((await progress()).detectedSteps.includes("model"), false);
  // ...or any saved provider offering at least one model.
  store.state.providers = [{
    id: "profile-fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9/v1", models: ["fixture-model"], hasKey: false,
  }];
  assert.ok((await progress()).detectedSteps.includes("model"));

  // first-message: bounded scan of the newest session files' first 64 KiB.
  const sessions = join(home, "sessions");
  await mkdir(sessions);
  const marker = JSON.stringify({ type: "user", role: "user", content: "Hello" });
  await writeFile(join(sessions, "session-big.jsonl"),
    JSON.stringify({ type: "assistant", role: "assistant", content: "x".repeat(64 * 1024) }) + "\n" + marker + "\n");
  state = await progress();
  assert.equal(state.detectedSteps.includes("first-message"), false, "marker past the 64 KiB file head");
  await rm(join(sessions, "session-big.jsonl"));
  await Promise.all(Array.from({ length: 64 }, (_, index) =>
    writeFile(join(sessions, `b-${String(index).padStart(3, "0")}.jsonl`),
      JSON.stringify({ type: "assistant", role: "assistant", content: "no user yet" }) + "\n")));
  await writeFile(join(sessions, "a-older.jsonl"), marker + "\n");
  state = await progress();
  assert.equal(state.detectedSteps.includes("first-message"), false, "older than the 64 newest files");
  await writeFile(join(sessions, "z-newest.jsonl"), marker + "\n");
  state = await progress();
  assert.deepEqual(state.detectedSteps, ["project", "model", "trust", "first-message"]);
  // A positive answer is kept for the server lifetime.
  await rm(sessions, { recursive: true, force: true });
  assert.ok((await progress()).detectedSteps.includes("first-message"));

  // addSteps/removeSteps interact with detected steps: removal cannot hide a detected step.
  const all = [...ONBOARDING_STEPS];
  store.state.defaults = { permissionPreset: "workspace-write" };
  const allDetected = await progress();
  assert.deepEqual(allDetected.detectedSteps, all);
  assert.deepEqual(allDetected.effectiveSteps, all);
  assert.deepEqual(allDetected.remainingSteps, []);
  assert.equal(allDetected.complete, true);
  assert.deepEqual(allDetected.steps, all);
  const added = await patch("/api/onboarding?detect=1", { addSteps: ["custom-step", "project"] });
  assert.deepEqual(added.completedSteps, ["custom-step", "project"]);
  assert.deepEqual(added.detectedSteps, all);
  assert.deepEqual(added.effectiveSteps, ["custom-step", ...all]);
  assert.deepEqual(added.remainingSteps, []);
  assert.equal(added.complete, true);
  const removed = await patch("/api/onboarding?detect=1", { removeSteps: ["project"] });
  assert.deepEqual(removed.completedSteps, ["custom-step"]);
  assert.ok(removed.detectedSteps.includes("project"));
  assert.deepEqual(removed.effectiveSteps, ["custom-step", ...all]);
  assert.deepEqual(removed.remainingSteps, []);
  // Plain PATCH/GET shapes stay the stored checklist only, including ?detect=0.
  const plainPatched = await patch("/api/onboarding", { addSteps: ["plain-step"] });
  assert.deepEqual(plainPatched.completedSteps, ["custom-step", "plain-step"]);
  assert.deepEqual(plainPatched.steps, all);
  for (const key of ["detectedSteps", "effectiveSteps", "remainingSteps", "complete", "firstRun"]) {
    assert.equal(key in plainPatched, false, key);
    assert.equal(key in (await get("/api/onboarding?detect=0")), false, key);
  }
});
