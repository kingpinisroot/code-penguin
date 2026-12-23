import assert from "node:assert/strict";
import { test } from "node:test";

import { BROWSER_POOL_LIMITS, BrowserPool, browserNavigationContext, browserSlotLabel } from "../../src/browser/pool.ts";

const JPEG = (size) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(size)]);

/**
 * Fake slot adapters: each records view calls and keeps its own page state.
 * `visible` follows the pool's isVisible() exactly like src/electron/browser-view.ts does.
 */
function harness(options = {}) {
  const adapters = new Map();
  const events = [];
  let bounds;
  let changes = 0;
  const pool = new BrowserPool({
    pollMs: 1,
    ...options,
    onChange: () => { changes += 1; },
    setBounds(value) {
      if (!value || typeof value.width !== "number") throw new Error("Invalid browser bounds.");
      bounds = value;
    },
    hasBounds: () => Boolean(bounds),
    createSlot(context) {
      const current = { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null, httpStatus: null };
      const adapter = {
        id: context.id, context, current, viewVisible: false, view: false, destroyed: false, layouts: [],
        getState: () => ({ ...current }),
        ensureView() { adapter.view = true; },
        setVisible(value) { events.push([context.id, "visible", value]); adapter.viewVisible = value; },
        layout() { adapter.layouts.push(context.isActive() && bounds ? "requested" : "default"); },
        async navigate(url) { adapter.view = true; current.url = url; current.title = `Title of ${url}`; },
        back() { events.push([context.id, "back"]); },
        forward() { events.push([context.id, "forward"]); },
        reload() { events.push([context.id, "reload"]); },
        destroy() { events.push([context.id, "destroy"]); adapter.destroyed = true; },
        page: {
          state: () => ({ ...current, visible: context.isVisible() && Boolean(bounds) }),
          async load(url) { current.url = url; current.title = `Title of ${url}`; current.httpStatus = 200; },
          history() {},
          stop() {},
          async evaluate() { return { ok: true }; },
          async click() {},
          async pressEnter() {},
          blockedOrigins: () => [],
          async capture() { return { width: 100, height: 50, encode: () => JPEG(10) }; },
        },
      };
      adapters.set(context.id, adapter);
      return adapter;
    },
  });
  return { pool, adapters, events, changes: () => changes };
}

const allow = { confirm: async () => true };

test("the first run reuses the primary slot; concurrent runs get their own slots", async () => {
  const { pool, adapters } = harness();
  assert.equal(pool.concurrent, true);
  await pool.navigate("https://manual.example/");
  const a = pool.bind("run-a", { sessionId: "session-a", label: "Fix the login page" });
  assert.equal(a.slotId, "primary", "the user's page stays inspectable by the first run");
  const stateA = await a.execute("browserState", {}, allow);
  assert.equal(stateA.state.url, "https://manual.example/");

  const b = pool.bind("run-b", { sessionId: "session-b", label: "Check pricing" });
  assert.equal(b.slotId, "run:run-b");
  const c = pool.bind("run-c", {});
  assert.equal(c.slotId, "run:run-c");
  // Both act at the same time, each on its own page.
  const [loadedB, loadedC] = await Promise.all([
    b.execute("browserNavigate", { url: "https://b.example/" }, allow),
    c.execute("browserNavigate", { url: "https://c.example/" }, allow),
  ]);
  assert.equal(loadedB.navigation.url, "https://b.example/");
  assert.equal(loadedC.navigation.url, "https://c.example/");
  assert.equal(adapters.get("primary").current.url, "https://manual.example/");

  const state = pool.getState();
  assert.equal(state.activeSlotId, "primary");
  assert.equal(state.url, "https://manual.example/", "top-level fields describe the active slot");
  assert.deepEqual(state.slots.map(({ id, kind, label, sessionId, runId, url, active }) => ({ id, kind, label, sessionId, runId, url, active })), [
    { id: "primary", kind: "primary", label: "Fix the login page", sessionId: "session-a", runId: "run-a", url: "https://manual.example/", active: true },
    { id: "run:run-b", kind: "run", label: "Check pricing", sessionId: "session-b", runId: "run-b", url: "https://b.example/", active: false },
    { id: "run:run-c", kind: "run", label: "Chat browser", sessionId: null, runId: "run-c", url: "https://c.example/", active: false },
  ]);
  c.setSession("session-c", "Third\nchat\u0007 title");
  assert.deepEqual(pool.getState().slots.at(-1).sessionId, "session-c");
  assert.equal(pool.getState().slots.at(-1).label, "Third chat title");
});

test("only the active slot is ever visible, and only while the window shows the browser", async () => {
  const { pool, adapters, events } = harness();
  assert.throws(() => pool.show(), /Set the browser bounds/);
  pool.bind("run-a");
  pool.bind("run-b");
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  assert.equal(adapters.get("primary").viewVisible, true);
  assert.equal(adapters.get("run:run-b").viewVisible, false);
  pool.selectSlot("run:run-b");
  assert.equal(adapters.get("primary").viewVisible, false);
  assert.equal(adapters.get("run:run-b").viewVisible, true);
  assert.equal(adapters.get("run:run-b").layouts.at(-1), "requested");
  assert.equal(adapters.get("primary").layouts.at(-1), "default", "a background slot keeps the default viewport");
  assert.equal(pool.getState().activeSlotId, "run:run-b");
  assert.ok(adapters.get("run:run-b").page.state().visible);
  assert.ok(!adapters.get("primary").page.state().visible);
  pool.hide();
  assert.equal(pool.getState().visible, false);
  assert.ok(!adapters.get("run:run-b").page.state().visible);
  assert.ok(events.filter(([, kind, value]) => kind === "visible" && value === true).length >= 1);
  assert.throws(() => pool.selectSlot("run:missing"), /Browser session not found/);
  assert.throws(() => pool.selectSlot(""), /Choose a browser session/);
  assert.throws(() => pool.selectSlot(42), /Choose a browser session/);
});

test("screenshots need the run's own slot to be shown, and the capture is re-checked", async () => {
  const { pool, adapters } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const a = pool.bind("run-a");
  const b = pool.bind("run-b");
  await a.execute("browserNavigate", { url: "https://a.example/" }, allow);
  await b.execute("browserNavigate", { url: "https://b.example/" }, allow);
  const shot = await a.execute("browserScreenshot", {}, allow);
  assert.equal(shot.screenshot.mimeType, "image/jpeg");
  await assert.rejects(b.execute("browserScreenshot", {}, allow), (error) => error.failure?.outcome === "page_changed");
  // The user switches tabs while A's capture is in flight: it is discarded.
  const capture = adapters.get("primary").page.capture;
  adapters.get("primary").page.capture = async () => { pool.selectSlot("run:run-b"); return capture(); };
  await assert.rejects(a.execute("browserScreenshot", {}, allow), (error) => error.failure?.outcome === "page_changed");
  assert.ok((await b.execute("browserScreenshot", {}, allow)).image);
  // Another project in the window: refused even for the shown slot.
  const other = pool.bind("run-c", { isCurrent: () => false });
  pool.selectSlot(other.slotId);
  await other.execute("browserNavigate", { url: "https://c.example/" }, allow);
  await assert.rejects(other.execute("browserScreenshot", {}, allow), (error) => error.failure?.outcome === "page_changed");
  // A hidden browser reports "hidden", as with a single browser.
  pool.hide();
  pool.selectSlot("run:run-b");
  await assert.rejects(b.execute("browserScreenshot", {}, allow), (error) => error.failure?.outcome === "hidden");
});

test("ending runs: the primary stays, background slots close, the shown slot stays until the user leaves it", async () => {
  const { pool, adapters } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const a = pool.bind("run-a", { label: "A", sessionId: "sa" });
  const b = pool.bind("run-b", { label: "B" });
  const c = pool.bind("run-c", { label: "C" });
  await b.execute("browserNavigate", { url: "https://b.example/" }, allow);
  pool.selectSlot("run:run-b");

  a.end();
  a.end();
  await assert.rejects(a.execute("browserState", {}, allow), /no longer controls/);
  const primary = pool.getState().slots.find(({ id }) => id === "primary");
  assert.deepEqual([primary.runId, primary.label, primary.sessionId], [null, "Browser", null]);
  assert.ok(!adapters.get("primary").destroyed);

  c.end();
  assert.ok(adapters.get("run:run-c").destroyed, "a background slot closes when its run ends");
  assert.deepEqual(pool.getState().slots.map(({ id }) => id), ["primary", "run:run-b"]);

  b.end();
  assert.ok(!adapters.get("run:run-b").destroyed, "the shown slot stays inspectable");
  assert.equal(pool.getState().url, "https://b.example/");
  assert.equal(pool.getState().slots[1].runId, null);
  assert.equal(pool.getState().slots[1].label, "B");

  // Leaving an idle slot that holds a page keeps it as that chat's tab.
  pool.selectSlot("primary");
  assert.ok(!adapters.get("run:run-b").destroyed);
  assert.deepEqual(pool.getState().slots.map(({ id }) => id), ["primary", "run:run-b"]);

  // The next run gets the primary again.
  assert.equal(pool.bind("run-d").slotId, "primary");
});

test("closeSlot closes idle run slots only", async () => {
  const { pool, adapters } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  pool.bind("run-a");
  const b = pool.bind("run-b");
  pool.selectSlot(b.slotId);
  assert.throws(() => pool.closeSlot("primary"), /main browser cannot be closed/);
  assert.throws(() => pool.closeSlot(b.slotId), /running conversation/);
  assert.throws(() => pool.closeSlot("run:nope"), /Browser session not found/);
  b.end();
  const state = pool.closeSlot(b.slotId);
  assert.ok(adapters.get(b.slotId).destroyed);
  assert.equal(state.activeSlotId, "primary");
  assert.equal(adapters.get("primary").viewVisible, true, "the primary is shown again");
});

test("at capacity an idle slot is reaped; with every slot running, bind returns undefined", async () => {
  const { pool, adapters } = harness({ maxSlots: 3 });
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const a = pool.bind("run-a");
  const b = pool.bind("run-b");
  const c = pool.bind("run-c");
  assert.equal(pool.size, 3);
  assert.equal(pool.bind("run-d"), undefined, "every slot belongs to a running conversation");
  pool.selectSlot(c.slotId);
  c.end();
  assert.ok(!adapters.get(c.slotId).destroyed, "the shown idle slot is kept");
  const d = pool.bind("run-d");
  assert.equal(d.slotId, "run:run-d");
  assert.ok(adapters.get(c.slotId).destroyed, "the idle slot made room");
  assert.equal(pool.getState().activeSlotId, "primary", "the reaped active slot hands the view back to the primary");
  assert.equal(adapters.get("primary").viewVisible, true);
  a.end();
  b.end();
  d.end();
  assert.equal(pool.size, 1);
});

test("destroyAll closes every slot; later binds and calls fail", async () => {
  const { pool, adapters } = harness();
  const a = pool.bind("run-a");
  const b = pool.bind("run-b");
  pool.destroyAll();
  assert.ok(adapters.get("primary").destroyed);
  assert.ok(adapters.get(b.slotId).destroyed);
  await assert.rejects(a.execute("browserState", {}, allow), /no longer controls/);
  assert.equal(pool.bind("run-c"), undefined);
  assert.throws(() => pool.selectSlot("primary"), /closed/);
  assert.deepEqual(pool.getState().slots, []);
  a.end();
  b.end();
});

test("slot labels are single-line and bounded", () => {
  assert.equal(browserSlotLabel(undefined), "Chat browser");
  assert.equal(browserSlotLabel("  \n\t "), "Chat browser");
  assert.equal(browserSlotLabel("a\u202eb\u2028c"), "a b c");
  const long = browserSlotLabel("🐧".repeat(200));
  assert.equal(Array.from(long).length, BROWSER_POOL_LIMITS.label);
  assert.ok(long.endsWith("…"));
  assert.ok(!/[\ud800-\udbff]$/.test(long.slice(0, -1)), "no split surrogate pair");
});

test("audit regressions: destroyAll ends active binding, createSlot callbacks avoid TDZ and slotId length is bounded", async () => {
  let seenVisible;
  let seenActive;
  let seenContext;
  let finishNav;
  const adapters = new Map();
  const pool = new BrowserPool({
    pollMs: 1,
    setBounds() {},
    createSlot(context) {
      // Calling context callbacks synchronously during creation must not hit TDZ.
      seenContext = context;
      seenVisible = context.isVisible();
      seenActive = context.isActive();
      context.onChange();
      const adapter = {
        id: context.id,
        destroyed: false,
        getState: () => ({ url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null, httpStatus: null }),
        ensureView() {},
        setVisible() {},
        layout() {},
        navigate() { return new Promise((resolve) => { finishNav = resolve; }); },
        back() {},
        forward() {},
        reload() {},
        destroy() { adapter.destroyed = true; },
        page: {
          state: () => ({ url: "", title: "", loading: false, canGoBack: false, canGoForward: false, visible: context.isVisible() }),
          async load() {},
          history() {},
          stop() {},
          async evaluate() { return null; },
          async click() {},
          async pressEnter() {},
          blockedOrigins: () => [],
        },
      };
      adapters.set(context.id, adapter);
      return adapter;
    },
  });
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const run = pool.bind("run-tdz");
  assert.equal(seenVisible, false);
  assert.equal(seenActive, false);
  assert.equal(seenContext.isVisible(), true);
  assert.equal(seenContext.isActive(), true);
  const tooLong = "x".repeat(BROWSER_POOL_LIMITS.slotId + 1);
  assert.throws(() => pool.selectSlot(tooLong), /Choose a browser session/);
  assert.throws(() => pool.closeSlot(tooLong), /Choose a browser session/);
  const navigating = pool.navigate("https://slow.example/");
  pool.destroyAll();
  finishNav();
  const afterDestroy = await navigating;
  assert.deepEqual(afterDestroy.slots, []);
  await assert.rejects(run.execute("browserState", {}, allow), /no longer controls/);
});

test("slots report used only after tool, navigation or page content and agentActive while bound", async () => {
  const nav = harness();
  assert.deepEqual(nav.pool.getState().slots.map(({ id, used, agentActive }) => ({ id, used, agentActive })),
    [{ id: "primary", used: false, agentActive: false }]);
  await nav.pool.navigate("");
  assert.equal(nav.pool.getState().slots[0].used, true, "navigation marks the active slot used");

  const url = harness();
  assert.equal(url.pool.getState().slots[0].used, false);
  url.adapters.get("primary").current.url = "https://direct.example/";
  assert.equal(url.pool.getState().slots[0].used, true, "non-empty page state marks the slot used");

  const { pool } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const run = pool.bind("run-a", { sessionId: "sa", label: "A" });
  let slot = pool.getState().slots.find(({ id }) => id === "primary");
  assert.deepEqual([slot.used, slot.agentActive], [false, false]);
  await run.execute("browserState", {}, allow);
  slot = pool.getState().slots.find(({ id }) => id === "primary");
  assert.deepEqual([slot.used, slot.agentActive], [true, true]);
  run.end();
  slot = pool.getState().slots.find(({ id }) => id === "primary");
  assert.deepEqual([slot.used, slot.agentActive], [true, false]);
});

test("used primary and run slots keep their chat identity and idle slots are reused or reaped", async () => {
  const { pool, adapters } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const a = pool.bind("run-a", { sessionId: "sa", label: "Chat A" });
  await a.execute("browserNavigate", { url: "https://a.example/" }, allow);
  a.end();
  let slots = pool.getState().slots;
  assert.deepEqual(slots.find(({ id }) => id === "primary").label, "Chat A");
  assert.equal(slots.find(({ id }) => id === "primary").sessionId, "sa");

  const b = pool.bind("run-b", { sessionId: "sb", label: "Chat B" });
  assert.equal(b.slotId, "run:run-b", "a different chat does not steal the used idle primary");
  await b.execute("browserNavigate", { url: "https://b.example/" }, allow);
  b.end();
  assert.ok(!adapters.get("run:run-b").destroyed, "a used idle background run stays open");

  pool.selectSlot("run:run-b");
  assert.deepEqual(
    (({ label, sessionId, used }) => [label, sessionId, used])(pool.getState().slots.find(({ id }) => id === "primary")),
    ["Chat A", "sa", true]);
  pool.selectSlot("primary");
  assert.deepEqual(
    (({ label, sessionId, used }) => [label, sessionId, used])(pool.getState().slots.find(({ id }) => id === "run:run-b")),
    ["Chat B", "sb", true]);

  const followPrimary = pool.bind("run-a2", { sessionId: "sa", label: "Chat A again" });
  assert.equal(followPrimary.slotId, "primary", "a follow-up run reuses its chat's idle primary");
  assert.equal(adapters.get("primary").current.url, "https://a.example/");
  followPrimary.end();
  const followRun = pool.bind("run-b2", { sessionId: "sb", label: "Chat B again" });
  assert.equal(followRun.slotId, "run:run-b", "a follow-up run reuses its chat's idle run slot");
  followRun.end();
  const other = pool.bind("run-c", { sessionId: "sc" });
  assert.equal(other.slotId, "run:run-c");
  other.end();
});

test("closeSlot closes an idle used run slot and maxSlots 1 or full capacity can share the primary", async () => {
  const close = harness();
  close.pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const a = close.pool.bind("run-a", { sessionId: "sa" });
  await a.execute("browserNavigate", { url: "https://a.example/" }, allow);
  a.end();
  const b = close.pool.bind("run-b", { sessionId: "sb" });
  await b.execute("browserNavigate", { url: "https://b.example/" }, allow);
  b.end();
  assert.ok(!close.adapters.get("run:run-b").destroyed);
  const state = close.pool.closeSlot("run:run-b");
  assert.ok(close.adapters.get("run:run-b").destroyed, "an idle used run slot can be closed");
  assert.deepEqual(state.slots.map(({ id }) => id), ["primary"]);
  assert.equal(state.activeSlotId, "primary");

  const single = harness({ maxSlots: 1 });
  single.pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const one = single.pool.bind("run-one", { sessionId: "s-one" });
  await one.execute("browserNavigate", { url: "https://one.example/" }, allow);
  one.end();
  assert.equal(single.pool.bind("run-two", { sessionId: "s-two" }).slotId, "primary", "maxSlots 1 shares the primary");

  const full = harness({ maxSlots: 2 });
  full.pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const first = full.pool.bind("run-first", { sessionId: "s-first" });
  await first.execute("browserNavigate", { url: "https://first.example/" }, allow);
  first.end();
  const running = full.pool.bind("run-running", { sessionId: "s-running" });
  const fallback = full.pool.bind("run-fallback", { sessionId: "s-fallback" });
  assert.equal(fallback.slotId, "primary", "at full capacity an idle primary is the fallback");
  assert.equal(full.pool.size, 2);
  running.end();
  fallback.end();
});

test("reapIdle reclaims the oldest background idle run slot at maxSlots", async () => {
  let now = 1000;
  const { pool, adapters } = harness({ maxSlots: 3, now: () => now });
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const a = pool.bind("run-a", { sessionId: "sa" });
  await a.execute("browserNavigate", { url: "https://a.example/" }, allow);
  a.end();
  now = 2000;
  const b = pool.bind("run-b", { sessionId: "sb" });
  await b.execute("browserNavigate", { url: "https://b.example/" }, allow);
  now = 3000;
  b.end();
  now = 4000;
  const c = pool.bind("run-c", { sessionId: "sc" });
  await c.execute("browserNavigate", { url: "https://c.example/" }, allow);
  now = 5000;
  c.end();
  now = 6000;
  const d = pool.bind("run-d", { sessionId: "sd" });
  assert.equal(d.slotId, "run:run-d");
  assert.ok(adapters.get("run:run-b").destroyed, "the oldest background idle run slot is reaped");
  assert.ok(!adapters.get("run:run-c").destroyed);
  assert.deepEqual(pool.getState().slots.map(({ id }) => id), ["primary", "run:run-c", "run:run-d"]);
  d.end();
});

test("non-browser runs restore a pre-loaded primary owner, ignore about:blank and guard destroyed navigate", async () => {
  const manual = harness();
  await manual.pool.navigate("https://manual.example/");
  const idleChat = manual.pool.bind("run-idle", { sessionId: "s-idle", label: "2+2?" });
  assert.equal(idleChat.slotId, "primary");
  assert.equal(manual.pool.getState().slots[0].used, false, "unowned pre-loaded primary is not marked used by an unrelated non-browser run");
  idleChat.end();
  let primary = manual.pool.getState().slots[0];
  assert.deepEqual([primary.sessionId, primary.label, primary.used], [null, "Browser", true]);

  const capped = harness({ maxSlots: 1 });
  const chatA = capped.pool.bind("run-a", { sessionId: "sa", label: "Chat A" });
  await chatA.execute("browserNavigate", { url: "https://a.example/" }, allow);
  chatA.end();
  const chatB = capped.pool.bind("run-b", { sessionId: "sb", label: "Chat B" });
  assert.equal(chatB.slotId, "primary");
  chatB.end();
  primary = capped.pool.getState().slots[0];
  assert.deepEqual([primary.sessionId, primary.label, primary.used], ["sa", "Chat A", true]);

  const blank = harness();
  blank.pool.getState();
  blank.adapters.get("primary").current.url = "about:blank";
  assert.equal(blank.pool.getState().slots[0].used, false, "about:blank does not count as page content");

  let finishNav;
  const asyncNav = harness();
  const slotA = asyncNav.pool.bind("run-a", { sessionId: "sa" });
  const slotB = asyncNav.pool.bind("run-b", { sessionId: "sb" });
  await slotB.execute("browserState", {}, allow);
  asyncNav.pool.selectSlot(slotB.slotId);
  asyncNav.adapters.get(slotB.slotId).navigate = () => new Promise((resolve) => { finishNav = resolve; });
  const navPromise = asyncNav.pool.navigate("https://slow.example/");
  slotB.end();
  asyncNav.pool.closeSlot(slotB.slotId);
  finishNav();
  const after = await navPromise;
  assert.equal(after.activeSlotId, "primary");
  assert.equal(asyncNav.adapters.get(slotB.slotId).destroyed, true);
  slotA.end();
});

const slotOf = (pool, id) => pool.getState().slots.find((slot) => slot.id === id);
const ownerOf = (pool, id) => (({ projectId, sessionId, label, used }) => [projectId, sessionId, label, used])(slotOf(pool, id));

test("slots carry their project, validate it and restore it after a run that never used the browser", async () => {
  const { pool } = harness();
  assert.equal(slotOf(pool, "primary").projectId, null);
  const a = pool.bind("run-a", { sessionId: "sa", projectId: "alpha", label: "Chat A" });
  assert.equal(slotOf(pool, "primary").projectId, "alpha");
  await a.execute("browserNavigate", { url: "https://a.example/" }, allow);
  a.end();
  assert.deepEqual(ownerOf(pool, "primary"), ["alpha", "sa", "Chat A", true]);
  const invalid = pool.bind("run-b", { sessionId: "sb", projectId: "x".repeat(BROWSER_POOL_LIMITS.projectId + 1) });
  assert.equal(slotOf(pool, invalid.slotId).projectId, null, "an oversized project ID is dropped");
  invalid.end();

  const unused = pool.bind("run-c", { sessionId: "sc", projectId: "beta" });
  unused.end();
  const blank = harness();
  blank.pool.bind("run-a", { sessionId: "sa", projectId: "alpha" }).end();
  assert.deepEqual(ownerOf(blank.pool, "primary"), [null, null, "Browser", false], "an unused primary belongs to nobody");

  const single = harness({ maxSlots: 1 });
  const owner = single.pool.bind("run-a", { sessionId: "sa", projectId: "alpha", label: "Chat A" });
  await owner.execute("browserNavigate", { url: "https://a.example/" }, allow);
  owner.end();
  const borrower = single.pool.bind("run-b", { sessionId: "sb", projectId: "beta", label: "Chat B" });
  assert.equal(slotOf(single.pool, "primary").projectId, "beta");
  borrower.end();
  assert.deepEqual(ownerOf(single.pool, "primary"), ["alpha", "sa", "Chat A", true]);
});

test("navigating from another project opens its own slot and keeps the first project's page", async () => {
  const { pool, adapters } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  await pool.navigate("https://alpha.example/", { projectId: "alpha", sessionId: "sa" });
  assert.deepEqual(ownerOf(pool, "primary"), ["alpha", "sa", "Browser", true]);

  let state = await pool.navigate("https://beta.example/", { projectId: "beta", sessionId: "sb", label: "Beta\nchat" });
  assert.equal(state.activeSlotId, "tab:1");
  assert.equal(state.url, "https://beta.example/");
  assert.deepEqual(ownerOf(pool, "tab:1"), ["beta", "sb", "Beta chat", true]);
  assert.equal(adapters.get("primary").current.url, "https://alpha.example/");
  assert.equal(adapters.get("primary").viewVisible, false);
  assert.equal(adapters.get("tab:1").viewVisible, true);

  // Back in the first project: its chat's slot is reused, never a third one.
  state = await pool.navigate("https://alpha.example/two", { projectId: "alpha", sessionId: "sa" });
  assert.deepEqual([state.activeSlotId, state.url, pool.size], ["primary", "https://alpha.example/two", 2]);
  // Without a context, or inside the project, the active slot navigates as before and keeps its owner.
  await pool.navigate("https://alpha.example/three");
  await pool.navigate("https://alpha.example/four", { projectId: "alpha", sessionId: "other" });
  assert.deepEqual(ownerOf(pool, "primary"), ["alpha", "sa", "Browser", true]);
  assert.equal(adapters.get("tab:1").current.url, "https://beta.example/");
  // The chat's next run continues on the page the user opened.
  assert.equal(pool.bind("run-b", { sessionId: "sb", projectId: "beta" }).slotId, "tab:1");
});

test("runs and refused addresses leave another project's page alone", async () => {
  const { pool } = harness();
  await pool.navigate("https://alpha.example/", { projectId: "alpha" });
  const beta = pool.bind("run-b", { sessionId: "sb", projectId: "beta" });
  assert.equal(beta.slotId, "run:run-b", "an unowned page of another project is not taken over");
  beta.end();
  const alpha = pool.bind("run-a", { sessionId: "sa", projectId: "alpha" });
  assert.equal(alpha.slotId, "primary", "the project's own run can inspect the page the user opened");

  // Beta's address goes to a new slot; a refusal removes that slot again.
  const refusing = harness();
  await refusing.pool.navigate("https://alpha.example/", { projectId: "alpha" });
  const createSlot = refusing.pool.options.createSlot;
  refusing.pool.options.createSlot = (context) => Object.assign(createSlot(context), {
    async navigate() { throw new Error("This address cannot be opened in the workbench browser."); },
  });
  await assert.rejects(refusing.pool.navigate("file:///etc/passwd", { projectId: "beta" }), /cannot be opened/);
  assert.deepEqual(refusing.pool.getState().slots.map(({ id }) => id), ["primary"]);
  assert.equal(refusing.pool.getState().activeSlotId, "primary");
  assert.ok(refusing.adapters.get("tab:1").destroyed);

  const full = harness({ maxSlots: 1 });
  await full.pool.navigate("https://alpha.example/", { projectId: "alpha", sessionId: "sa" });
  const running = full.pool.bind("run-a", { sessionId: "sa", projectId: "alpha" });
  await assert.rejects(full.pool.navigate("https://beta.example/", { projectId: "beta" }), /belongs to a running conversation/);
  assert.equal(full.adapters.get("primary").current.url, "https://alpha.example/");
  running.end();
  await full.pool.navigate("https://beta.example/", { projectId: "beta", sessionId: "sb" });
  assert.deepEqual(ownerOf(full.pool, "primary").slice(0, 2), ["beta", "sb"], "a single idle slot changes hands");
});

test("closing an idle used primary leaves a fresh blank one; a running or blank primary cannot close", async () => {
  const { pool, adapters, changes } = harness();
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  assert.throws(() => pool.closeSlot("primary"), /main browser cannot be closed/, "blank");
  const a = pool.bind("run-a", { sessionId: "sa", projectId: "alpha", label: "Chat A" });
  await a.execute("browserNavigate", { url: "https://a.example/" }, allow);
  assert.throws(() => pool.closeSlot("primary"), /main browser cannot be closed/, "running");
  a.end();

  const old = adapters.get("primary");
  const before = changes();
  let state = pool.closeSlot("primary");
  assert.ok(old.destroyed);
  assert.notEqual(adapters.get("primary"), old);
  assert.equal(adapters.get("primary").viewVisible, true, "the blank primary takes the view's place");
  assert.deepEqual([state.activeSlotId, state.url, state.slots.length], ["primary", "", 1]);
  assert.deepEqual(ownerOf(pool, "primary"), [null, null, "Browser", false]);
  assert.equal(changes(), before + 1);
  old.context.onChange();
  assert.equal(changes(), before + 1, "a late event of the closed page is ignored");
  assert.equal(old.context.isVisible(), false);
  assert.throws(() => pool.closeSlot("primary"), /main browser cannot be closed/);

  // Another tab of the same project is shown next; another project's tab is not.
  await pool.navigate("https://alpha.example/", { projectId: "alpha", sessionId: "sa" });
  const second = pool.bind("run-b", { sessionId: "sb", projectId: "alpha" });
  await second.execute("browserNavigate", { url: "https://alpha.example/b" }, allow);
  second.end();
  const other = pool.bind("run-c", { sessionId: "sc", projectId: "beta" });
  await other.execute("browserNavigate", { url: "https://beta.example/" }, allow);
  other.end();
  state = pool.closeSlot("primary");
  assert.equal(state.activeSlotId, "run:run-b");
  assert.equal(adapters.get("run:run-b").viewVisible, true);
  assert.deepEqual(state.slots.map(({ id }) => id), ["primary", "run:run-b", "run:run-c"], "the primary stays the first tab");
  state = pool.closeSlot("run:run-b");
  assert.equal(state.activeSlotId, "primary");
  assert.equal(adapters.get("run:run-c").viewVisible, false);
});

test("a navigation context from the renderer is checked and clipped", () => {
  assert.equal(browserNavigationContext(undefined), undefined);
  assert.deepEqual(browserNavigationContext({ projectId: "alpha", sessionId: null, extra: "dropped" }), { projectId: "alpha", sessionId: null });
  assert.equal(Array.from(browserNavigationContext({ label: "x".repeat(300) }).label).length, BROWSER_POOL_LIMITS.label);
  for (const invalid of ["alpha", [], { projectId: 1 }, { projectId: "" }, { sessionId: "x".repeat(129) }, { label: {} }]) {
    assert.throws(() => browserNavigationContext(invalid), /Invalid browser navigation context/);
  }
});

test("taking over another project's idle primary at full capacity clears its page when used", async () => {
  const { pool, adapters } = harness({ maxSlots: 2 });
  pool.show({ x: 0, y: 0, width: 800, height: 600 });
  const alpha = pool.bind("run-alpha", { sessionId: "sa", projectId: "alpha", label: "Alpha" });
  await alpha.execute("browserNavigate", { url: "https://alpha.example/" }, allow);
  alpha.end();
  const oldPrimary = adapters.get("primary");

  const betaRun = pool.bind("run-beta", { sessionId: "sb", projectId: "beta", label: "Beta" });
  const gamma = pool.bind("run-gamma", { sessionId: "sc", projectId: "gamma", label: "Gamma" });
  assert.equal(gamma.slotId, "primary", "at full capacity the idle primary is reused");
  assert.ok(!oldPrimary.destroyed, "a run that has not used the browser yet keeps the old page for restore");
  assert.equal(pool.getState().url, "", "the old project's page is hidden while borrowed");
  assert.equal(pool.getState().slots[0].projectId, "gamma");
  const state = await gamma.execute("browserState", {}, allow);
  assert.ok(oldPrimary.destroyed, "the previous project's page is destroyed once the new run uses the browser");
  assert.equal(state.state.url, "");
  assert.equal(pool.getState().url, "");
  betaRun.end();
  gamma.end();
});
