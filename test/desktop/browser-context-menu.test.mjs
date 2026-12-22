import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { appendSessionEvent } from "../../src/sessions/index.ts";
import { threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

// Stands in for Electron's native menu: `menu()` opens one, `choose()` clicks a row and closes it.
const bridge = `
  window.menus = []; window.calls = []; window.listeners = [];
  window.open = (...args) => { calls.push(["window.open", ...args]); return null; };
  const file = name => async request => { calls.push([name, request]); return { ok: true }; };
  window.penguinDesktop = {
    showContextMenu(options) {
      window.closeMenu?.();
      menus.push(structuredClone(options));
      return new Promise(resolve => { window.closeMenu = resolve; });
    },
    onContextMenuAction(callback) { listeners.push(callback); return () => {}; },
    copyCode: async text => { window.copied = text; },
    workbench: { revealFile: file("reveal"), openFile: file("open") },
  };
  window.menu = target => {
    const node = typeof target === "string" ? document.querySelector(target) : target;
    if (!node) throw Error("Nothing at " + target);
    const count = menus.length;
    node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 50 }));
    if (menus.length !== count + 1) throw Error("No menu at " + target);
    return rows();
  };
  window.rows = () => menus.at(-1).actions.map(a => a.type === "separator" ? "-" : a.role ?? (a.disabled ? "(" + a.label + ")" : a.label));
  window.idOf = label => menus.at(-1).actions.find(a => a.label === label && !a.disabled).id;
  window.fire = id => { for (const listener of listeners) listener(id); };
  window.choose = label => { fire(idOf(label)); closeMenu(); };
  window.select = (from, to = from) => {
    const range = document.createRange();
    range.setStart(from, 0);
    range.setEnd(to, to.childNodes.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  };`;

const edit = ["cut", "copy", "paste", "selectAll"];
const none = async () => {};

async function menuPage(t, seed = none) {
  const page = await threadPage(t, async (create, places) => {
    if (await seed(create, places) !== "own chat") await create("Menu chat");
  }, undefined, bridge);
  const { evaluate, until } = page;
  const json = value => JSON.stringify(value);
  return { ...page,
    menu: async (target, expected) => assert.deepEqual(await evaluate(`menu(${json(target)})`), expected),
    choose: label => evaluate(`choose(${json(label)})`),
    copied: async (label, text) => {
      await evaluate(`window.copied = undefined; choose(${json(label)})`);
      await until("window.copied !== undefined");
      assert.equal(await evaluate("window.copied"), text);
    } };
}

const pathRows = ["Copy relative path", "Reveal in File Manager", "Open externally", "Attach to chat (@)"];

test("the open file offers saving, editing and its path", threadBrowser, async t => {
  const { evaluate, until, menu, choose, copied, workspace } = await menuPage(t, async (_create, { workspace }) => {
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "note.txt"), "first\n");
    await writeFile(join(workspace, "readme.md"), "[Site](https://example.com/docs) text\n\n```js\nlet a = 1;\n```\n");
  });
  await evaluate('q("#activity-toggle").click(); q("#tab-files").click()');
  await until('q("#panel-files [title=src]")');
  await evaluate('q("#panel-files [title=src]").click()');
  await until('q(".wb-children button")');
  await evaluate('q(".wb-children button").click()');
  await until('q("#panel-files .wb-code")');
  // Reading: nothing to save, cut or paste.
  await menu("#panel-files .wb-code", ["(Save)", "-", "(Copy)", "selectAll", "-", ...pathRows]);
  await evaluate('select(q("#panel-files .wb-code code"))');
  await menu("#panel-files .wb-code", ["(Save)", "-", "copy", "selectAll", "-", ...pathRows]);

  await evaluate('[...document.querySelectorAll("#panel-files .wb-action")].find(b => b.textContent === "Edit").click()');
  await until('q(".cm-content") === document.activeElement');
  await menu(".cm-content", ["(Save)", "-", ...edit, "-", ...pathRows]);
  await evaluate(`document.execCommand("insertText", false, "new ")`);
  await until('q(".wb-path").textContent.startsWith("●")');
  // The line numbers take no focus, so the menu puts it back into the text.
  await evaluate("document.activeElement.blur()");
  await menu(".cm-gutters", ["Save", "-", ...edit, "-", ...pathRows]);
  assert.ok(await evaluate('q(".cm-content") === document.activeElement'));
  await copied("Copy relative path", "src/note.txt");
  await menu(".cm-content", ["Save", "-", ...edit, "-", ...pathRows]);
  await choose("Reveal in File Manager");
  await menu(".cm-content", ["Save", "-", ...edit, "-", ...pathRows]);
  await choose("Open externally");
  const calls = await evaluate("calls");
  assert.deepEqual(calls.map(([name, request]) => [name, request.path, Boolean(request.projectId)]),
    [["reveal", "src/note.txt", true], ["open", "src/note.txt", true]]);
  await menu(".cm-content", ["Save", "-", ...edit, "-", ...pathRows]);
  await evaluate('q("#prompt").value = "See"; q("#prompt").dispatchEvent(new Event("input")); q("#prompt").setSelectionRange(3, 3)');
  await choose("Attach to chat (@)");
  await until('q("#prompt").value === "See @src/note.txt "');
  assert.ok(await evaluate('!!q("#pending-attachments .attachment-chip[data-kind=file]")'));
  await menu(".cm-content", ["Save", "-", ...edit, "-", ...pathRows]);
  await choose("Save");
  await until('!q(".cm-content") && q("#panel-files .wb-code")');
  assert.equal(await readFile(join(workspace, "src", "note.txt"), "utf8"), "new first\n");

  // A Markdown preview keeps its links and code blocks.
  await evaluate('q("#files-expand").click(); q("#panel-files .wb-list [title=\\"readme.md\\"]").click()');
  await until('q("#panel-files .wb-viewer .code-block")');
  await menu("#panel-files .wb-viewer a[href]", ["Open link", "Copy link", "-", "(Save)", "-", "copy", "selectAll", "-", ...pathRows]
    .map(row => row === "copy" ? "(Copy)" : row));
  assert.equal((await evaluate('menu("#panel-files .wb-viewer .code-block")'))[0], "Copy code");
});

test("the file tree tells files and folders apart", threadBrowser, async t => {
  const { evaluate, until, menu, choose, copied } = await menuPage(t, async (_create, { workspace }) => {
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "a.txt"), "a\n");
  });
  await evaluate('q("#activity-toggle").click(); q("#tab-files").click()');
  await until('q("#panel-files [title=src]")');
  const folder = ["Open", "Attach to chat (@)", "-", "Copy relative path", "Reveal in File Manager"];
  await menu("#panel-files [title=src] svg", folder);
  await choose("Open");
  await until('q(".wb-children button")');
  await menu("#panel-files [title=src]", ["Collapse", ...folder.slice(1)]);
  await choose("Reveal in File Manager");
  assert.equal(await evaluate("calls.at(-1)[1].path"), "src");
  await menu(".wb-children button span", [...folder, "Open externally"]);
  await copied("Copy relative path", "src/a.txt");
  // A refresh replaces the row while the menu is open.
  await menu(".wb-children button", [...folder, "Open externally"]);
  await evaluate(`const old = q(".wb-children button"); old.replaceWith(Object.assign(old.cloneNode(true), { onclick() { window.fresh = true; } }))`);
  await choose("Open");
  assert.equal(await evaluate("window.fresh"), true);
  await menu(".wb-children button", [...folder, "Open externally"]);
  await evaluate('q(".wb-children button").remove()');
  await choose("Open");
  await until('q("#toasts").textContent.includes("no longer available")');

  await menu("#panel-files [title=src]", ["Collapse", ...folder.slice(1)]);
  await choose("Attach to chat (@)");
  await until('q("#prompt").value === "@src "');
  assert.ok(await evaluate('!!q("#pending-attachments .attachment-chip[data-kind=folder]")'));
  await evaluate('q("#insert-code").click()');
  await menu("#panel-files [title=src]", ["Collapse", "(Attach to chat (@))", ...folder.slice(2)]);
});

test("the Git panel stages or unstages a changed file", threadBrowser, async t => {
  let git;
  const { evaluate, until, workspace } = await menuPage(t, async (_create, { workspace, home }) => {
    const { setProjectTrust } = await import("../../src/config/index.ts");
    await setProjectTrust(home, workspace, true);
    git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
    git("init", "-q");
    await writeFile(join(workspace, "gone.txt"), "gone\n");
    git("add", ".");
    git("-c", "user.name=Tester", "-c", "user.email=t@example.org", "commit", "-qm", "First");
    await rm(join(workspace, "gone.txt"));
    await writeFile(join(workspace, "a → b.txt"), "new\n");
  });
  await evaluate('q("#workbench-toggle").click(); q("#tab-diffs").click()');
  const added = '#panel-diffs [data-path="a → b.txt"]';
  await until(`q('${added}') && q('#panel-diffs [data-path="gone.txt"]')`);
  const rows = verb => [verb, "-", "Open file", "View diff", "-", "Copy relative path", "Reveal in File Manager"];
  // The watcher can replace the list at any time, so find the row, open its menu and choose in one step.
  const ready = verb => `[...document.querySelectorAll('${added}')].find(row =>
    row.parentElement.querySelector(".wb-git-index:enabled")?.textContent === "${verb}")`;
  async function act(verb, label) {
    await until(`(() => {
      const row = ${ready(verb)};
      if (!row) return false;
      window.seen = menu(row);
      choose(${JSON.stringify(label)});
      return true;
    })()`);
    assert.deepEqual(await evaluate("seen"), rows(verb));
  }
  await until(`q('#panel-diffs [data-path="gone.txt"]') && (window.seen = menu('#panel-diffs [data-path="gone.txt"]'))`);
  assert.deepEqual(await evaluate("seen"),
    ["Stage", "-", "(Open file)", "View diff", "-", "Copy relative path", "(Reveal in File Manager)"]);
  await act("Stage", "Copy relative path");
  await until('window.copied === "a → b.txt"');
  await act("Stage", "Stage");
  await until(ready("Unstage") + " !== undefined");
  assert.equal(git("-c", "core.quotePath=false", "diff", "--cached", "--name-only"), "a → b.txt");
  await act("Unstage", "View diff");
  await until('q("#panel-diffs .wb-patch")?.textContent.includes("+new")');
  await act("Unstage", "Open file");
  await until('q("#panel-files .wb-code")?.textContent.includes("new")');
  await evaluate('q("#workbench-toggle").click(); q("#tab-diffs").click()');
  await act("Unstage", "Unstage");
  await until(ready("Stage") + " !== undefined");
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.equal(await readFile(join(workspace, "a → b.txt"), "utf8"), "new\n");
});

test("code blocks offer the actions of their toolbar", threadBrowser, async t => {
  const long = Array.from({ length: 14 }, (_, index) => `line ${index}`).join("\n");
  const { evaluate, until, menu, choose, copied } = await menuPage(t, async (create, { workspace }) => {
    await writeFile(join(workspace, "demo.js"), "const demo = 1;\n");
    const session = await create("Code");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Show" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant",
      content: "Here:\n\n```js demo.js\nconst demo = 1;\n```\n\n```text\n" + long + "\n```" });
    return "own chat";
  });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll("#messages .code-block").length === 2');
  const named = ["Copy code", "-", "Insert into composer", "Open in Files", "Wrap lines"];
  await menu(".code-block .code-line", named);
  await copied("Copy code", "const demo = 1;");
  await evaluate('select(q(".code-block .code-line > :first-child"))');
  await menu(".code-block .code-line", [named[0], "Copy selection", ...named.slice(1)]);
  await evaluate("getSelection().removeAllRanges()");
  await copied("Copy selection", "const");
  // A selection elsewhere is not this block's.
  await evaluate('select(q(".assistant-response .markdown p"))');
  await menu(".code-block .code-line", named);
  await choose("Wrap lines");
  assert.equal(await evaluate('q(".code-block").dataset.wrap'), "on");
  await menu(".code-block", [...named.slice(0, 4), "Unwrap lines"]);
  await choose("Insert into composer");
  assert.equal(await evaluate('q("#prompt").value.trim()'), "```js\nconst demo = 1;\n```");
  await menu(".code-block", [...named.slice(0, 4), "Unwrap lines"]);
  await choose("Open in Files");
  await until('q("#panel-files .wb-path").textContent === "demo.js"');

  const other = async expected => assert.deepEqual(
    await evaluate('menu(document.querySelectorAll("#messages .code-block")[1])'), expected);
  await other(["Copy code", "-", "Insert into composer", "Wrap lines", "Collapse"]);
  await choose("Collapse");
  assert.equal(await evaluate('document.querySelectorAll("#messages .code-block")[1].dataset.collapsed'), "true");
  await other(["Copy code", "-", "Insert into composer", "Wrap lines", "Expand"]);
  await copied("Copy code", long);
});

test("messages and links offer only what they can do", threadBrowser, async t => {
  const answer = "A [safe link](https://example.com/a?b=1) and a [script](javascript:alert(1)).";
  const { evaluate, until, menu, choose, copied } = await menuPage(t, async create => {
    const session = await create("Talk");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Question" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: answer });
    return "own chat";
  });
  await evaluate('q(".session").click()');
  await until('q(".assistant-response .message-actions")');
  const user = ["Copy message", "Quote", "-", "Edit", "Revert", "Fork"];
  const assistant = ["Copy message", "Quote", "-", "Regenerate", "Fork"];
  await menu(".message.user .chat-text", user);
  await copied("Copy message", "Question");
  await menu(".assistant-response p", assistant);
  await copied("Copy message", answer);
  await menu(".assistant-response a[href]", ["Open link", "Copy link", "-", ...assistant]);
  await copied("Copy link", "https://example.com/a?b=1");
  await menu(".assistant-response a[href]", ["Open link", "Copy link", "-", ...assistant]);
  await choose("Open link");
  assert.deepEqual(await evaluate("calls"), [["window.open", "https://example.com/a?b=1", "_blank", "noopener,noreferrer"]]);
  // Even a link that slipped past the renderer gets no link rows.
  for (const href of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "#settings"]) {
    await evaluate(`q("#bad")?.remove();
      q(".assistant-response p").append(Object.assign(document.createElement("a"), { id: "bad", textContent: "bad", href: ${JSON.stringify(href)} }))`);
    await menu("#bad", assistant);
  }
  await evaluate('select(q(".message.user .chat-text"))');
  await menu(".message.user .chat-text", ["Copy selection", "-", ...user]);
  await copied("Copy selection", "Question");
  await menu(".assistant-response p", assistant);

  // Hidden or locked actions disappear.
  await evaluate('for (const b of document.querySelectorAll(".message.user [data-branch-action]")) b.disabled = true; getSelection().removeAllRanges()');
  await menu(".message.user .chat-text", ["Copy message", "Quote"]);
  await choose("Quote");
  await until('q("#prompt").value.startsWith("> Question")');
  await evaluate('for (const b of document.querySelectorAll(".message.user [data-branch-action]")) b.disabled = false');
  await menu(".message.user .chat-text", user);
  await choose("Edit");
  await until('q("#editing-message textarea") === document.activeElement');
  await menu("#editing-message textarea", edit);
  await evaluate('q(".message.user .message-actions").remove()');
  await menu(".message.user .chat-text", ["(Copy)", "selectAll"]);
});

test("a chat row reuses its own menu", threadBrowser, async t => {
  const { evaluate, until, menu, choose } = await menuPage(t, async create => {
    const session = await create("Row chat");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Hello there" });
    return "own chat";
  });
  const rows = ["Open chat", "-", "Rename", "Fork", "Export", "Delete"];
  await until('q(".session-row [data-chat-action=fork-chat]:enabled")');
  await menu(".session-row .session span", rows);
  await choose("Open chat");
  await until('q(".message.user")');
  for (const [label, title] of [["Rename", "Rename chat"], ["Fork", "Fork"], ["Delete", "Delete"]]) {
    await menu(".session-row", rows);
    await choose(label);
    await until(`q("#dialog").open && q("#dialog-title").textContent.startsWith(${JSON.stringify(title)})`);
    await evaluate('q("#dialog").close()');
  }
  // Watch the row's own button instead of downloading a file.
  await menu(".session-row", rows);
  await evaluate('q(".session-row [data-chat-action=export]").onclick = () => { window.exported = true; }');
  await choose("Export");
  assert.equal(await evaluate("window.exported"), true);
  // A running chat locks its history actions, also when that happens under an open menu.
  await menu(".session-row", rows);
  await evaluate('q(".session-row [data-chat-action=delete]").disabled = true; q(".session-row [data-chat-action=fork-chat]").disabled = true');
  await choose("Delete");
  assert.equal(await evaluate('q("#dialog").open'), false);
  await menu(".session-row", ["Open chat", "-", "Rename", "(Fork)", "Export", "(Delete)"]);
});

test("the composer offers editing, code blocks, Markdown and history", threadBrowser, async t => {
  const { evaluate, until, menu, choose, send } = await menuPage(t);
  await until('q("#insert-code:enabled")');
  const rows = [...edit, "-", "Insert code block", "Prompt history"];
  // A real right click, as the browser delivers it.
  const point = await evaluate('(() => { const { x, y } = q("#prompt").getBoundingClientRect(); return { x: x + 8, y: y + 8 }; })()');
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, ...point, button: "right", clickCount: 1 });
  }
  await until("menus.length === 1");
  assert.deepEqual(await evaluate("rows()"), rows);
  assert.ok(await evaluate('document.activeElement === q("#prompt")'));
  await choose("Insert code block");
  assert.ok(await evaluate('!q("#code-composer").hidden'));
  await menu("#code-composer-input", edit);
  await menu("#prompt", [...edit, "-", "Close code block", "Prompt history"]);
  await choose("Close code block");
  assert.ok(await evaluate('q("#code-composer").hidden'));

  await evaluate('q("#prompt").focus(); document.execCommand("insertText", false, "# Title")');
  await until('!q("#markdown-toggle").hidden && !q("#composer-markdown").hidden');
  const raw = [...edit, "-", "Insert code block", "Show raw Markdown", "Prompt history"];
  await menu("#composer-markdown h1", raw);
  await choose("Show raw Markdown");
  await until('q("#composer-markdown").hidden && !q("#prompt").hidden');
  await menu("#prompt", raw.map(row => row.replace("raw", "formatted")));
  await choose("Show formatted Markdown");
  await until('!q("#composer-markdown").hidden');
  await menu("#composer-markdown", raw);
  await choose("Prompt history");
  await until('q("#dialog").open && q("#dialog-title").textContent === "Prompt history"');
});

test("other fields and plain text keep the edit commands", threadBrowser, async t => {
  const { evaluate, until, menu } = await menuPage(t);
  if (!await evaluate('q("#search").checkVisibility()')) await evaluate('q("#menu").click()');
  await until('q("#search").checkVisibility({ visibilityProperty: true })');
  await menu("#search", edit);
  assert.ok(await evaluate('document.activeElement === q("#search")'));
  await evaluate('q("#search").value = "abc"; q("#search").readOnly = true; q("#search").setSelectionRange(0, 0)');
  await menu("#search", ["(Copy)", "selectAll"]);
  await evaluate('q("#search").setSelectionRange(0, 2)');
  await menu("#search", ["copy", "selectAll"]);
  await evaluate('q("#search").blur(); getSelection().removeAllRanges()');
  await menu("#empty", ["(Copy)", "selectAll"]);
  await evaluate('select(q("#empty h1, #empty h2, #empty p"))');
  await menu("#empty", ["copy", "selectAll"]);
  // Keyboard menus carry no position.
  await evaluate('q("#empty").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))');
  assert.ok(await evaluate("menus.at(-1).y > 0"));
});

test("an old, repeated or late action does nothing", threadBrowser, async t => {
  const { evaluate, until, reload } = await menuPage(t);
  await until('q(".session-row [data-chat-action=rename]:enabled")');
  assert.equal(await evaluate("listeners.length"), 1);
  await evaluate(`window.count = 0; new MutationObserver(() => { if (q("#dialog").open) count++; }).observe(q("#dialog"), { attributeFilter: ["open"] });
    menu(".session-row"); window.first = idOf("Rename"); menu(".session-row"); window.second = idOf("Rename")`);
  assert.ok(await evaluate("first !== second && first.length <= 128"));
  await evaluate('fire(first); fire("Rename"); fire(""); fire(undefined)');
  assert.equal(await evaluate('q("#dialog").open'), false);
  // Electron may report the click just after the menu has closed.
  await evaluate("closeMenu(); void 0");
  await evaluate("fire(second)");
  await until('q("#dialog").open && count === 1');
  await evaluate('q("#dialog").close(); fire(second)');
  assert.equal(await evaluate('q("#dialog").open'), false);
  // Without a click, the handlers expire soon after closing.
  await evaluate('menu(".session-row"); window.third = idOf("Rename"); closeMenu(); setTimeout(() => { window.expired = true; }, 1200)');
  await until("window.expired");
  await evaluate("fire(third)");
  assert.equal(await evaluate('q("#dialog").open'), false);
  // A menu that was open during a reload belongs to the old page.
  const old = await evaluate('menu(".session-row"); idOf("Rename")');
  await reload('q(".session-row [data-chat-action=rename]:enabled")');
  await evaluate(`menu(".session-row"); fire(${JSON.stringify(old)})`);
  assert.equal(await evaluate('q("#dialog").open'), false);
});

test("every menu is tidy and a failed menu is reported", threadBrowser, async t => {
  const { evaluate, until } = await menuPage(t);
  await until('q("#insert-code:enabled") && q(".session-row [data-chat-action=rename]")');
  // Rows can be missing at either end of a group.
  await evaluate('for (const name of ["rename", "fork-chat", "export", "delete"]) q(`.session-row [data-chat-action=${name}]`)?.remove()');
  assert.deepEqual(await evaluate('menu(".session-row")'), ["Open chat"]);
  await evaluate('for (const id of ["insert-code", "prompt-history"]) q("#" + id).id = "moved-" + id');
  assert.deepEqual(await evaluate('menu("#prompt")'), edit);
  await evaluate('for (const node of document.querySelectorAll("button, input, p, h1, h2, section, li")) menu(node)');
  assert.ok(await evaluate(`menus.every(({ actions }) => actions.length && actions.length <= 20 && actions.every((a, i) =>
    a.type !== "separator" || (i && i < actions.length - 1 && actions[i - 1].type !== "separator")))`));
  await evaluate('penguinDesktop.showContextMenu = async () => { throw Error("Menu failed"); }; q("#empty").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); void 0');
  await until('document.body.textContent.includes("Menu failed")');
});
