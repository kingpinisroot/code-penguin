import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import {
  EMPTY_VIEW_STATE, UiStateStore, validateViewState,
} from "../../src/desktop/ui-state.ts";
import {
  LAYOUT_LIMITS, LOWER_LEAVES, TOOLS, UPPER_LEAVES, clampLowerHeight, closeSlot, defaultWidth, emptyLayout,
  focusedLeaf, hasLower, isLowerLeaf, isUpperLeaf, isWorkbenchLeaf, layoutStorageKeys, migrateLayout, openLeaf,
  parseLayout, slotOf, toggleLower, toggleTool, toolOf, widthLimits,
} from "../../src/desktop/workbench-layout.ts";

const stateFields = { view: "chat" };

test("TOOLS maps every tool to its destination, slot and leaves", () => {
  assert.deepEqual(Object.keys(TOOLS), ["changes", "files", "terminal", "browser", "sidechat", "context"]);
  assert.deepEqual(TOOLS.changes, { destination: "Git", slot: "upper", leaves: ["diffs", "review"] });
  assert.deepEqual(TOOLS.files, { destination: "Tools", slot: "upper", leaves: ["files"] });
  assert.deepEqual(TOOLS.terminal, { destination: "Tools", slot: "lower", leaves: ["terminal"] });
  assert.deepEqual(TOOLS.browser, { destination: "Tools", slot: "upper", leaves: ["browser"] });
  assert.deepEqual(TOOLS.sidechat, { destination: "Tools", slot: "lower", leaves: ["sidechat"] });
  assert.deepEqual(TOOLS.context, { destination: "Tools", slot: "upper", leaves: ["details", "drafts", "artifacts"] });
  assert.ok(Object.isFrozen(TOOLS));
  assert.deepEqual([...UPPER_LEAVES], ["diffs", "review", "files", "browser", "details", "drafts", "artifacts"]);
  assert.deepEqual([...LOWER_LEAVES], ["terminal", "sidechat"]);
});

test("slotOf, toolOf and leaf guards classify each leaf", () => {
  for (const leaf of UPPER_LEAVES) {
    assert.equal(slotOf(leaf), "upper", leaf);
    assert.equal(isUpperLeaf(leaf), true, leaf);
    assert.equal(isLowerLeaf(leaf), false, leaf);
    assert.equal(isWorkbenchLeaf(leaf), true, leaf);
    assert.ok(TOOLS[toolOf(leaf)].leaves.includes(leaf), leaf);
  }
  for (const leaf of LOWER_LEAVES) {
    assert.equal(slotOf(leaf), "lower", leaf);
    assert.equal(isLowerLeaf(leaf), true, leaf);
    assert.equal(isUpperLeaf(leaf), false, leaf);
    assert.equal(isWorkbenchLeaf(leaf), true, leaf);
    assert.ok(TOOLS[toolOf(leaf)].leaves.includes(leaf), leaf);
  }
  assert.equal(toolOf("diffs"), "changes");
  assert.equal(toolOf("review"), "changes");
  assert.equal(toolOf("files"), "files");
  assert.equal(toolOf("browser"), "browser");
  assert.equal(toolOf("details"), "context");
  assert.equal(toolOf("drafts"), "context");
  assert.equal(toolOf("artifacts"), "context");
  assert.equal(toolOf("terminal"), "terminal");
  assert.equal(toolOf("sidechat"), "sidechat");
  for (const invalid of ["", "terminal ", "git", null, undefined, 42, {}]) {
    assert.equal(isWorkbenchLeaf(invalid), false, String(invalid));
    assert.equal(isUpperLeaf(invalid), false, String(invalid));
    assert.equal(isLowerLeaf(invalid), false, String(invalid));
  }
});

test("emptyLayout starts closed with default sizes", () => {
  assert.deepEqual(emptyLayout(), { upper: null, lower: [], focus: "upper", lowerHeight: 333, widths: {} });
  assert.notEqual(emptyLayout(), emptyLayout());
});

test("openLeaf shows an upper leaf, keeps lower leaves, and de-duplicates lower leaves at the end", () => {
  let layout = emptyLayout();
  layout = openLeaf(layout, "files");
  assert.deepEqual(layout, { upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {} });
  layout = openLeaf(layout, "terminal");
  assert.deepEqual(layout, { upper: "files", lower: ["terminal"], focus: "lower", lowerHeight: 333, widths: {} });
  layout = openLeaf(layout, "sidechat");
  assert.deepEqual(layout, { upper: "files", lower: ["terminal", "sidechat"], focus: "lower", lowerHeight: 333, widths: {} });
  // Re-opening the older lower leaf moves it last and never duplicates it.
  layout = openLeaf(layout, "terminal");
  assert.deepEqual(layout.lower, ["sidechat", "terminal"]);
  // Opening an upper leaf replaces the previous one and keeps both lower leaves.
  layout = openLeaf(layout, "diffs");
  assert.deepEqual(layout, {
    upper: "diffs", lower: ["sidechat", "terminal"], focus: "upper", lowerHeight: 333, widths: {},
  });
  // Input layouts are never mutated.
  const before = structuredClone(layout);
  openLeaf(layout, "files");
  closeSlot(layout, "lower");
  assert.deepEqual(layout, before);
  assert.equal(hasLower(layout, "terminal"), true);
  assert.equal(hasLower(layout, "sidechat"), true);
  assert.equal(hasLower(openLeaf(emptyLayout(), "files"), "terminal"), false);
});

test("closeSlot closes a slot or one lower leaf and hands the focus to the slot that stays", () => {
  const both = (focus = "upper") => ({
    upper: "files", lower: ["terminal", "sidechat"], focus, lowerHeight: 333, widths: {},
  });

  // Closing the upper slot focuses the lower one.
  assert.deepEqual(closeSlot(both("upper"), "upper"), {
    upper: null, lower: ["terminal", "sidechat"], focus: "lower", lowerHeight: 333, widths: {},
  });
  // Closing only an upper leaf that is not shown changes nothing.
  assert.deepEqual(closeSlot(both("upper"), "upper", "diffs"), both("upper"));
  assert.deepEqual(closeSlot({ ...both("upper"), upper: "diffs" }, "upper", "review"),
    { ...both("upper"), upper: "diffs" });

  // Closing one lower leaf keeps the other and the focus in the lower slot.
  assert.deepEqual(closeSlot(both("lower"), "lower", "terminal"), {
    upper: "files", lower: ["sidechat"], focus: "lower", lowerHeight: 333, widths: {},
  });
  // Closing a leaf that is not open leaves the lower slot untouched.
  assert.deepEqual(closeSlot({ ...both("lower"), lower: ["sidechat"] }, "lower", "terminal"), {
    upper: "files", lower: ["sidechat"], focus: "lower", lowerHeight: 333, widths: {},
  });
  // Closing the last lower leaf while focused there returns the focus to the upper slot.
  assert.deepEqual(closeSlot({ ...both("lower"), lower: ["terminal"] }, "lower", "terminal"), {
    upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  // Closing the whole lower slot removes every lower leaf.
  assert.deepEqual(closeSlot(both("lower"), "lower"), {
    upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  // An empty layout stays closed and focused on the upper slot.
  assert.deepEqual(closeSlot(emptyLayout(), "upper"), emptyLayout());
});

test("toggleLower and toggleTool open and close their tools, reopening the last upper leaf", () => {
  let layout = emptyLayout();
  layout = toggleLower(layout, "terminal");
  assert.deepEqual(layout, { upper: null, lower: ["terminal"], focus: "lower", lowerHeight: 333, widths: {} });
  layout = toggleLower(layout, "sidechat");
  assert.deepEqual(layout, { upper: null, lower: ["terminal", "sidechat"], focus: "lower", lowerHeight: 333, widths: {} });
  layout = toggleLower(layout, "terminal");
  assert.deepEqual(layout, { upper: null, lower: ["sidechat"], focus: "lower", lowerHeight: 333, widths: {} });
  layout = toggleLower(layout, "sidechat");
  assert.deepEqual(layout, emptyLayout());

  // First click on an upper tool opens its first leaf.
  assert.deepEqual(toggleTool(emptyLayout(), "changes"), openLeaf(emptyLayout(), "diffs"));
  assert.deepEqual(toggleTool(emptyLayout(), "context"), openLeaf(emptyLayout(), "details"));
  // Clicking the tool already shown closes it.
  assert.deepEqual(toggleTool(openLeaf(emptyLayout(), "diffs"), "changes"), emptyLayout());
  // A different upper tool replaces the leaf.
  assert.deepEqual(toggleTool(openLeaf(emptyLayout(), "files"), "changes"), openLeaf(emptyLayout(), "diffs"));
  // A remembered upper leaf reopens, but only one the tool owns.
  assert.deepEqual(toggleTool(emptyLayout(), "changes", { changes: "review" }), openLeaf(emptyLayout(), "review"));
  assert.deepEqual(toggleTool(emptyLayout(), "changes", { changes: "files" }), openLeaf(emptyLayout(), "diffs"));
  // An upper tool toggle leaves an open lower leaf alone and focuses the upper slot.
  const withTerminal = openLeaf(emptyLayout(), "terminal");
  assert.deepEqual(toggleTool(withTerminal, "files"), {
    upper: "files", lower: ["terminal"], focus: "upper", lowerHeight: 333, widths: {},
  });
  // Lower tools toggle their own leaf and never close the upper slot.
  assert.deepEqual(toggleTool(withTerminal, "terminal"), emptyLayout());
  assert.deepEqual(toggleTool({ ...withTerminal, upper: "files" }, "terminal"), {
    upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(toggleTool(withTerminal, "sidechat"), {
    upper: null, lower: ["terminal", "sidechat"], focus: "lower", lowerHeight: 333, widths: {},
  });
});

test("focusedLeaf names the leaf of the route from the focused slot", () => {
  const layout = (upper, lower, focus) => ({ upper, lower, focus, lowerHeight: 333, widths: {} });
  assert.equal(focusedLeaf(layout("files", ["terminal", "sidechat"], "upper")), "files");
  assert.equal(focusedLeaf(layout("files", ["terminal", "sidechat"], "lower")), "sidechat");
  // A missing leaf in the focused slot falls back to the other slot.
  assert.equal(focusedLeaf(layout(null, ["terminal"], "upper")), "terminal");
  assert.equal(focusedLeaf(layout("files", [], "lower")), "files");
  assert.equal(focusedLeaf(emptyLayout()), null);
});

test("widthLimits, defaultWidth and clampLowerHeight enforce the documented sizes", () => {
  assert.deepEqual(LAYOUT_LIMITS, {
    lowerHeight: 333, minUpperHeight: 240, minLowerHeight: 160, maxLowerHeight: 10_000,
    minWidth: 360, maxWidth: 1040, chatWidth: 416, gitWidth: 920, gitNarrowWidth: 480, toolsWidth: 440,
  });
  // Plenty of room: capped at maxWidth.
  assert.deepEqual(widthLimits({ innerWidth: 2560, mainOffsetLeft: 268, railWidth: 64 }),
    { min: 360, max: 1040 });
  // The chat keeps 416px beside the rail.
  assert.deepEqual(widthLimits({ innerWidth: 1600, mainOffsetLeft: 268, railWidth: 64 }),
    { min: 360, max: 852 });
  assert.deepEqual(widthLimits({ innerWidth: 1920, mainOffsetLeft: 268, railWidth: 64 }),
    { min: 360, max: 1040 });
  // Too narrow: the minimum wins, never a negative maximum.
  assert.deepEqual(widthLimits({ innerWidth: 500, mainOffsetLeft: 0, railWidth: 64 }),
    { min: 360, max: 360 });

  const wide = widthLimits({ innerWidth: 1920, mainOffsetLeft: 268, railWidth: 64 });
  const medium = widthLimits({ innerWidth: 1600, mainOffsetLeft: 268, railWidth: 64 });
  const narrow = widthLimits({ innerWidth: 800, mainOffsetLeft: 0, railWidth: 0 });
  assert.equal(medium.max, 852);
  assert.equal(narrow.max, 384);
  assert.equal(defaultWidth("Git", wide), 920);
  assert.equal(defaultWidth("Git", medium), 480);
  assert.equal(defaultWidth("Git", narrow), 480);
  assert.equal(defaultWidth("Git", { min: 360, max: 919 }), 480);
  assert.equal(defaultWidth("Git", { min: 360, max: 920 }), 920);
  assert.equal(defaultWidth("Tools", wide), 440);
  assert.equal(defaultWidth("Tools", narrow), 440);

  // Default 333 fits in one unit; the upper slot keeps at least 240 and the lower at least 160.
  assert.equal(clampLowerHeight(333, 760), 333);
  assert.equal(clampLowerHeight(400, 760), 400);
  assert.equal(clampLowerHeight(900, 760), 520);
  assert.equal(clampLowerHeight(10, 760), 160);
  assert.equal(clampLowerHeight(NaN, 760), 333);
  assert.equal(clampLowerHeight(Infinity, 760), 333);
  assert.equal(clampLowerHeight(333, 400), 160);
  assert.equal(clampLowerHeight(333, 500), 260);
  // Rounding keeps whole pixels.
  assert.equal(clampLowerHeight(300.6, 760), 301);
  assert.equal(clampLowerHeight(333, 400.4), 160);
});

test("parseLayout validates every field, fills defaults and clamps the height", () => {
  assert.deepEqual(parseLayout({}), {
    upper: null, lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(parseLayout({
    upper: "diffs", lower: ["sidechat", "terminal"], focus: "lower", lowerHeight: 500,
    widths: { Git: 700, Tools: 320, Other: 999 }, unknown: "dropped",
  }), {
    upper: "diffs", lower: ["sidechat", "terminal"], focus: "lower", lowerHeight: 500,
    widths: { Git: 700, Tools: 320 },
  });
  // Focus defaults to the lower slot when only lower leaves are saved.
  assert.equal(parseLayout({ lower: ["terminal"] }).focus, "lower");
  assert.equal(parseLayout({ upper: "files" }).focus, "upper");
  // The stored height is clamped between the minimum and the storage maximum.
  assert.equal(parseLayout({ lowerHeight: -10 }).lowerHeight, 160);
  assert.equal(parseLayout({ lowerHeight: 0 }).lowerHeight, 160);
  assert.equal(parseLayout({ lowerHeight: 159.5 }).lowerHeight, 160);
  assert.equal(parseLayout({ lowerHeight: 20_000 }).lowerHeight, 10_000);
  // A parsed layout is a new object with a new lower array.
  const input = { lower: ["terminal"] };
  const parsed = parseLayout(input);
  assert.notEqual(parsed.lower, input.lower);
  for (const invalid of [
    null, undefined, "layout", 42, [], true,
    { upper: "terminal" }, { upper: "git" }, { upper: 42 },
    { lower: "terminal" }, { lower: ["files"] }, { lower: ["terminal", "terminal"] }, { lower: [42] },
    { focus: "middle" }, { focus: null }, { focus: 1 },
    { lowerHeight: "333" }, { lowerHeight: Infinity }, { lowerHeight: NaN },
    { widths: null }, { widths: [] }, { widths: "wide" },
    { widths: { Git: 0 } }, { widths: { Git: -5 } }, { widths: { Git: Infinity } }, { widths: { Git: "500" } },
    { widths: { Tools: 0 } }, { widths: { Tools: -1 } }, { widths: { Tools: null } },
  ]) {
    assert.equal(parseLayout(invalid), undefined, JSON.stringify(invalid));
  }
});

test("migrateLayout reads durable, tab and legacy width sources without widening saved widths", () => {
  // No sources: a closed layout with no forced widths.
  assert.deepEqual(migrateLayout({}), {
    upper: null, lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });

  // A durable layout wins over the tab record.
  const durable = { upper: "files", lower: ["sidechat"], focus: "lower", lowerHeight: 420, widths: { Git: 700 } };
  const tabs = { version: 2, active: "diffs", panels: {} };
  assert.deepEqual(migrateLayout({ durable, tabs }), durable);

  // A legacy active leaf fills its slot alone.
  assert.deepEqual(migrateLayout({ tabs: { version: 2, active: "diffs", panels: {} } }), {
    upper: "diffs", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(migrateLayout({ tabs: { version: 2, active: "files", panels: {} } }), {
    upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(migrateLayout({ tabs: { version: 2, active: "terminal", panels: {} } }), {
    upper: null, lower: ["terminal"], focus: "lower", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(migrateLayout({ tabs: { version: 2, active: "sidechat", panels: {} } }), {
    upper: null, lower: ["sidechat"], focus: "lower", lowerHeight: 333, widths: {},
  });

  // Version 2 records may carry slots beside their old fields.
  assert.deepEqual(migrateLayout({
    tabs: { version: 2, active: "diffs", upper: "review", lower: ["terminal"], focus: "lower", lowerHeight: 300, panels: {} },
  }), {
    upper: "review", lower: ["terminal"], focus: "lower", lowerHeight: 300, widths: {},
  });
  // Malformed slot fields fall back to the old active leaf.
  assert.deepEqual(migrateLayout({
    tabs: { version: 2, active: "files", upper: "terminal", lower: [] },
  }), {
    upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });

  // Tabs may be stored as JSON text; invalid JSON or an unknown active leaf is ignored.
  assert.deepEqual(migrateLayout({ tabs: JSON.stringify({ version: 2, active: "terminal", panels: {} }) }), {
    upper: null, lower: ["terminal"], focus: "lower", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(migrateLayout({ tabs: "{not json" }), {
    upper: null, lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  assert.deepEqual(migrateLayout({ tabs: { version: 1, active: "unknown" } }), {
    upper: null, lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });
  // An invalid durable layout falls back to the tab record.
  assert.deepEqual(migrateLayout({ durable: { upper: "bogus" }, tabs: { active: "files" } }), {
    upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: {},
  });

  // Width precedence: durable layout, panel v2, project width, global width.
  assert.deepEqual(migrateLayout({
    durable: { upper: "files", lower: [], focus: "upper", lowerHeight: 333, widths: { Git: 700 } },
    panels: { Git: "500", Tools: "350" }, projectWidth: "480", globalWidth: "440",
  }).widths, { Git: 700, Tools: 350 });
  assert.deepEqual(migrateLayout({ panels: { Git: "504" }, projectWidth: "480", globalWidth: "440" }).widths,
    { Git: 504, Tools: 480 });
  assert.deepEqual(migrateLayout({ projectWidth: "480", globalWidth: "440" }).widths, { Git: 480, Tools: 480 });
  assert.deepEqual(migrateLayout({ globalWidth: "440" }).widths, { Git: 440, Tools: 440 });
  // A destination without any saved width has no entry: its default applies later.
  assert.deepEqual(migrateLayout({ panels: { Git: "504" } }).widths, { Git: 504 });
  assert.equal("Tools" in migrateLayout({ panels: { Git: "504" } }).widths, false);

  // Saved widths are kept exactly, even when narrower than today's defaults.
  assert.equal(migrateLayout({ panels: { Git: "504" } }).widths.Git, 504);
  assert.equal(migrateLayout({ panels: { Git: "300" } }).widths.Git, 300);
  assert.equal(migrateLayout({ panels: { Tools: "300" } }).widths.Tools, 300);
  assert.equal(migrateLayout({ durable: { widths: { Git: 420 } } }).widths.Git, 420);
  // Non-numeric, empty, zero and negative stored strings fall through to the next source.
  assert.deepEqual(migrateLayout({
    panels: { Git: "wide", Tools: "-5" }, projectWidth: "", globalWidth: "410",
  }).widths, { Git: 410, Tools: 410 });
  assert.deepEqual(migrateLayout({ panels: { Git: "0" }, projectWidth: "480" }).widths, { Git: 480, Tools: 480 });
  // Non-string panel values are accepted when positive.
  assert.deepEqual(migrateLayout({ panels: { Git: 600 } }).widths, { Git: 600 });

  assert.deepEqual(layoutStorageKeys("demo"), {
    tabs: "penguin-tabs:demo",
    panels: { Git: "penguin-panel-v2:demo:Git", Tools: "penguin-panel-v2:demo:Tools" },
    projectWidth: "penguin-workbench-width:demo",
    globalWidth: "workbench-width",
  });
});

test("validateViewState omits layout when absent and validates it when present", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const plain = validateViewState({ view: "chat", chatId: "chat-1" }, now);
  assert.equal("layout" in plain, false);
  assert.deepEqual(plain, {
    view: "chat", chatId: "chat-1", settingsSection: null, workbenchTab: null, filePath: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const withLayout = validateViewState({ ...stateFields, layout: {
    upper: "diffs", lower: ["terminal"], focus: "lower", lowerHeight: 300, widths: { Git: 640 },
  } }, now);
  assert.deepEqual(withLayout.layout, {
    upper: "diffs", lower: ["terminal"], focus: "lower", lowerHeight: 300, widths: { Git: 640 },
  });
  // An explicit null layout is accepted and omitted from the validated state.
  assert.equal("layout" in validateViewState({ ...stateFields, layout: null }, now), false);
  // An invalid layout throws a 400 invalid_parameter error naming layout.
  assert.throws(() => validateViewState({ ...stateFields, layout: { upper: "terminal" } }, now), (error) =>
    error.status === 400 && error.code === "invalid_parameter" && error.details?.parameter === "layout");
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-layout-state-")));
  const home = join(root, "home");
  const workspace = join(root, "project");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  await Promise.all([mkdir(home), mkdir(workspace)]);
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const projects = [{ id: "alpha", name: "Alpha", workspace, sources: [] }];
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => ({ projects, activeProjectId: "alpha" }), save: async () => {},
      key: async () => undefined, keyStorage: () => false, mcpAuthToken: async () => undefined,
    },
  });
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
    home, workspace,
    get: (path, expected = 200) => request(path, "GET", undefined, expected),
    put: (path, body, expected = 200) => request(path, "PUT", body, expected),
  };
}

test("ViewState.layout is omitted until saved, kept when PUT omits it, removed by null and rejected when invalid",
  { timeout: 30_000 }, async (t) => {
    const { home, get, put } = await fixture(t);
    const initial = await get("/api/view-state?projectId=alpha");
    assert.deepEqual(initial, {
      projectId: "alpha", ...EMPTY_VIEW_STATE,
    });
    assert.equal("layout" in initial, false);

    const layout = {
      upper: "diffs", lower: ["terminal", "sidechat"], focus: "lower", lowerHeight: 360,
      widths: { Git: 640, Tools: 420 },
    };
    const saved = await put("/api/view-state?projectId=alpha", {
      view: "chat", chatId: "chat-1", workbenchTab: "diffs", layout,
    });
    assert.deepEqual(saved.layout, layout);
    assert.deepEqual((await get("/api/view-state?projectId=alpha")).layout, layout);

    // Saving only the route (layout omitted) keeps the stored layout.
    const routeOnly = await put("/api/view-state?projectId=alpha", { view: "chat", workbenchTab: "files" });
    assert.equal(routeOnly.workbenchTab, "files");
    assert.deepEqual(routeOnly.layout, layout);
    assert.deepEqual((await get("/api/view-state?projectId=alpha")).layout, layout);
    // The store keeps it too.
    assert.deepEqual((await new UiStateStore(home).viewState("alpha")).layout, layout);

    // Invalid layouts fail with 400 invalid_parameter and leave the stored one untouched.
    for (const bad of [
      "terminal", 42, [], { upper: "terminal" }, { lower: ["terminal", "terminal"] },
      { focus: "middle" }, { lowerHeight: "360" }, { widths: { Git: 0 } }, { widths: { Git: -5 } },
    ]) {
      const error = await put("/api/view-state?projectId=alpha", { view: "chat", layout: bad }, 400);
      assert.equal(error.code, "invalid_parameter", JSON.stringify(bad));
      assert.deepEqual(error.details, { parameter: "layout" }, JSON.stringify(bad));
    }
    assert.deepEqual((await get("/api/view-state?projectId=alpha")).layout, layout);

    // A partial layout is filled with defaults and stored clamped.
    const partial = await put("/api/view-state?projectId=alpha", { layout: { lower: ["terminal"] } });
    assert.deepEqual(partial.layout, {
      upper: null, lower: ["terminal"], focus: "lower", lowerHeight: 333, widths: {},
    });

    // Explicit null removes the stored layout, and the field disappears from the response.
    const cleared = await put("/api/view-state?projectId=alpha", { view: "chat", layout: null });
    assert.equal("layout" in cleared, false);
    const after = await get("/api/view-state?projectId=alpha");
    assert.equal("layout" in after, false);
    assert.equal(after.view, "chat");

    // The file itself has no layout key once removed.
    const stored = JSON.parse(await readFile(join(home, "desktop-ui-state.json"), "utf8"));
    assert.equal("layout" in stored.viewStates.alpha, false);

    // A damaged stored layout is dropped without losing the rest of the view.
    await writeFile(join(home, "desktop-ui-state.json"), JSON.stringify({
      version: 1,
      viewStates: { alpha: {
        view: "chat", workbenchTab: "files", layout: { upper: "bogus" }, updatedAt: "2026-01-01T00:00:00.000Z",
      } },
      onboarding: { completedSteps: [], dismissed: false },
    }));
    const damaged = await get("/api/view-state?projectId=alpha");
    assert.equal(damaged.view, "chat");
    assert.equal(damaged.workbenchTab, "files");
    assert.equal("layout" in damaged, false);
  });
