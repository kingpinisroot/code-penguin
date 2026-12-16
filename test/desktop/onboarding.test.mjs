import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import {
  ONBOARDING_STEPS, UI_STATE_LIMITS, applyOnboardingPatch,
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
