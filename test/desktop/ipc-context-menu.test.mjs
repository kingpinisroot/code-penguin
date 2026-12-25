import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { transform } from "esbuild";
import { contextMenuItems, MAX_MENU_ACTIONS } from "../../src/electron/context-menu.ts";
import { menuSession, tidyEntries, webAddress } from "../../src/desktop/context-menu.ts";

const separator = { type: "separator" };
const row = (id, label = id) => ({ id, label });

test("the main process keeps only allowed roles and valid custom rows", () => {
  assert.deepEqual(contextMenuItems(["cut", "copy", "paste", "selectAll"].map(role => ({ role, label: "Mine", click: "x" }))),
    ["cut", "copy", "paste", "selectAll"].map(role => ({ role })));
  assert.deepEqual(contextMenuItems([{ role: "quit" }, { role: "toggleDevTools", id: "x", label: "Copy" }, null, "copy", 1, {}]), []);
  assert.deepEqual(contextMenuItems([row("a", "Open"), { ...row("b", "Save"), disabled: true, accelerator: "Ctrl+S", submenu: [] }]),
    [{ id: "a", label: "Open", enabled: true }, { id: "b", label: "Save", enabled: false }]);
  for (const id of [undefined, null, "", 0, 7, {}, "x".repeat(129)]) assert.deepEqual(contextMenuItems([{ id, label: "Open" }]), []);
  assert.equal(contextMenuItems([row("x".repeat(128), "Open")]).length, 1);
});

test("menu labels are one short line", () => {
  const label = value => contextMenuItems([{ id: "a", label: value }])[0]?.label;
  assert.equal(label("  Open\r\n\u0000file\u2028now\u009f "), "Open file now");
  assert.equal(label("🐧".repeat(100)), "🐧".repeat(80));
  for (const empty of ["", " \n\t", "\u0007", undefined, null, 5, {}]) assert.equal(label(empty), undefined);
});

test("menus are capped and separators only stand between rows", () => {
  const full = Array.from({ length: MAX_MENU_ACTIONS }, (_, index) => row(String(index)));
  assert.equal(MAX_MENU_ACTIONS, 20);
  assert.equal(contextMenuItems(full).length, 20);
  assert.deepEqual(contextMenuItems([...full, row("20")]), []);
  for (const actions of [undefined, null, {}, "copy", [], [separator], [separator, separator]]) assert.deepEqual(contextMenuItems(actions), []);
  // A dropped row must not leave two separators behind.
  assert.deepEqual(contextMenuItems([separator, { role: "copy" }, separator, row("x", " "), separator, { role: "paste" }, separator]),
    [{ role: "copy" }, separator, { role: "paste" }]);
  assert.deepEqual(tidyEntries(["separator", undefined, { role: "copy" }, "separator", undefined, "separator", { role: "paste" }, "separator"]),
    [{ role: "copy" }, "separator", { role: "paste" }]);
});

test("only addresses outside the app count as links", () => {
  const app = "http://127.0.0.1:4000";
  assert.equal(webAddress("https://example.com/a?b=c", app), "https://example.com/a?b=c");
  assert.equal(webAddress("HTTP://example.com", app), "http://example.com/");
  for (const href of ["javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "file:///etc/passwd", "mailto:a@example.com",
    "https://user:secret@example.com/", "http://127.0.0.1:4000/#x", "nonsense", ""]) assert.equal(webAddress(href, app), undefined, href);
});

test("a menu yields one action, and older menus yield none", async () => {
  let next = 0;
  const session = menuSession(() => "menu" + ++next, 5);
  const run = () => {};
  const other = () => {};
  const open = () => session.open([{ key: "a", label: "A", run }, "separator", { role: "copy" },
    { key: "b", label: "B", run: other }, { key: "c", label: "C", disabled: true, run }]);
  const first = open();
  assert.deepEqual(first.actions, [{ id: "menu1:a", label: "A", disabled: false }, separator, { role: "copy" },
    { id: "menu1:b", label: "B", disabled: false }, { id: "menu1:c", label: "C", disabled: true }]);
  const second = open();
  assert.equal(session.take("menu1:a"), undefined);
  assert.equal(session.take("menu2:c"), undefined);
  // Closing the older menu late does not touch the newer one.
  first.closed();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.take("menu2:b"), other);
  assert.equal(session.take("menu2:b"), undefined);
  assert.equal(session.take("menu2:a"), undefined);
  second.closed();
  // Electron may report the click just after the menu has closed, but not much later.
  const third = open();
  third.closed();
  assert.equal(session.take("menu3:a"), run);
  open().closed();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.take("menu4:a"), undefined);
});

/** Loads src/electron/ipc.ts with a stand-in for the electron module. No handler used here needs the server. */
async function mainProcess() {
  const handlers = new Map(), menus = [];
  const electron = {
    clipboard: {}, dialog: {}, shell: {}, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Menu: { buildFromTemplate: template => ({ popup: options => menus.push({ template, options }) }) },
  };
  const { code } = await transform(await readFile(new URL("../../src/electron/ipc.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" });
  const modules = { electron, "./context-menu.js": { contextMenuItems }, "../desktop/server.js": {} };
  const module = { exports: {} };
  new Function("module", "require", code)(module, name => modules[name]);
  const window = {};
  module.exports.registerIpcHandlers({ window, fromWindow: event => event.trusted });
  const sent = [];
  const sender = { destroyed: false, isDestroyed() { return this.destroyed; }, send: (...args) => sent.push(args) };
  return { handlers, menus, sent, sender, window, show: (options, trusted = true) => handlers.get("show-context-menu")({ trusted, sender }, options) };
}

test("show-context-menu resolves when the menu closes", async () => {
  const { menus, sent, sender, window, show } = await mainProcess();
  let closed = false;
  const shown = show({ x: 10.4, y: 20.6, actions: [separator, { role: "copy" }, separator, row("m:open", "Open"), separator] })
    .then(() => { closed = true; });
  await new Promise(setImmediate);
  assert.equal(closed, false);
  const [{ template, options }] = menus;
  assert.deepEqual([options.window === window, options.x, options.y], [true, 10, 21]);
  assert.deepEqual(template.map(({ click, ...item }) => item), [{ role: "copy" }, separator, { label: "Open", enabled: true }]);
  template[2].click();
  assert.deepEqual(sent, [["context-menu-action", "m:open"]]);
  options.callback();
  await shown;
  sender.destroyed = true;
  template[2].click();
  assert.equal(sent.length, 1);
  await show({ x: 1, y: 1, actions: [separator, { role: "quit" }] });
  await show({ x: NaN, y: 1, actions: [{ role: "copy" }] });
  await show(undefined);
  await show({ x: 1, y: 1, actions: [{ role: "copy" }] }, false);
  assert.equal(menus.length, 1);
});

test("the preload copies only known fields and can unsubscribe", async () => {
  let bridge;
  const invoked = [], listeners = new Set();
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
    ipcRenderer: {
      invoke: (...args) => { invoked.push(args); },
      on: (_channel, listener) => listeners.add(listener),
      removeListener: (_channel, listener) => listeners.delete(listener),
    },
  };
  vm.runInNewContext(await readFile(new URL("../../dist/electron/preload.cjs", import.meta.url), "utf8"), { require: () => electron });
  const actions = [{ role: "copy", click: 1 }, { type: "separator", id: "x" }, { id: "a", label: "Open", disabled: 1, submenu: [] },
    { id: 3, label: "No" }, { id: "b" }, null, ...Array.from({ length: 20 }, () => ({ role: "cut" }))];
  bridge.showContextMenu({ x: 1, y: 2, actions, window: "other" });
  bridge.showContextMenu();
  const [first, second] = JSON.parse(JSON.stringify(invoked));
  assert.equal(first[0], "show-context-menu");
  assert.deepEqual(Object.keys(first[1]), ["x", "y", "actions"]);
  assert.deepEqual(first[1].actions.slice(0, 4), [{ role: "copy" }, separator, { id: "a", label: "Open", disabled: true }, { role: "cut" }]);
  assert.equal(first[1].actions.length, 17);
  assert.deepEqual(second[1].actions, []);
  const seen = [];
  const stop = bridge.onContextMenuAction(id => seen.push(id));
  for (const listener of listeners) listener({}, "a");
  stop();
  assert.deepEqual([seen, listeners.size], [["a"], 0]);
});

test("every call the preload offers has a handler and a caller in the UI", async () => {
  const preload = await readFile(new URL("../../src/electron/preload.ts", import.meta.url), "utf8");
  // browser-view.ts registers the embedded browser's channels.
  const channels = [...preload.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map(match => match[1]).filter(name => !name.startsWith("workbench-browser:"));
  assert.deepEqual([...new Set(channels)].sort(), [...(await mainProcess()).handlers.keys()].sort());
  const desktop = new URL("../../src/desktop/", import.meta.url);
  const files = (await readdir(desktop)).filter(name => name.endsWith(".ts") && name !== "ipc-types.ts");
  const ui = (await Promise.all(files.map(name => readFile(new URL(name, desktop), "utf8")))).join("\n");
  const calls = [...preload.matchAll(/^ {2}(\w+): \(/gm)].map(match => match[1]);
  assert.ok(calls.includes("copyCode"));
  assert.deepEqual(calls.filter(name => !new RegExp(`\\.${name}\\b`).test(ui)), []);
});
