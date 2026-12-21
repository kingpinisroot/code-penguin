import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";
import { archiveThread, searchThreads, updateThreadMetadata } from "../../src/sessions/threads.ts";
import {
  EMPTY_VIEW_STATE, UI_STATE_LIMITS, UiStateStore, normalizeViewFilePath, validateViewState,
} from "../../src/desktop/ui-state.ts";
import {
  SEARCH_KINDS, SETTINGS_CATALOG, isTraversalQuery, parseSearchRequest, scoreFile, scoreMatch, searchSettings,
} from "../../src/desktop/search.ts";

function profile(store) {
  return {
    get: () => ({ projects: structuredClone(store.projects), activeProjectId: store.activeProjectId }),
    save: async () => {},
    key: async () => undefined,
    keyStorage: () => true,
    mcpAuthToken: async () => undefined,
  };
}

const DEFAULT_CONFIG = {
  version: 1,
  model: { provider: "openai-compatible", name: "fixture-model" },
  skills: [
    { id: "guide", name: "Guide", description: "Searchable review guide", instructions: "SECRET-SKILL-INSTRUCTIONS" },
    { id: "off-skill", name: "Off skill", description: "Disabled helper", instructions: "x", enabled: false },
  ],
  hooks: [{ event: "pre_tool", command: "secret-hook-command" }],
  mcpServers: {
    "docs-server": { transport: "http", url: "https://docs.example/mcp" },
    "auth-server": { transport: "http", url: "https://auth.example/mcp", authType: "bearer" },
    "off-server": { transport: "http", url: "https://off.example/mcp", disabled: true },
  },
};

async function fixture(t, config = DEFAULT_CONFIG, preferenceOverrides = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-search-view-")));
  const home = join(root, "home");
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  const outside = join(root, "outside");
  await Promise.all([
    mkdir(home), mkdir(join(alpha, "src"), { recursive: true }), mkdir(beta), mkdir(outside),
  ]);
  await Promise.all([
    writeFile(join(alpha, "src", "penguin.ts"), 'export const penguin = "FILE-CONTENT-SECRET";\n'),
    writeFile(join(alpha, "src", "core.ts"), "export const core = 1;\n"),
    writeFile(join(alpha, "README.md"), "# Alpha\n"),
    writeFile(join(alpha, ".env"), "ALPHA_SECRET=1\n"),
    writeFile(join(alpha, ".env.local"), "LOCAL_SECRET=1\n"),
    writeFile(join(alpha, ".env.example"), "EXAMPLE=1\n"),
    writeFile(join(alpha, "env-notes.txt"), "env notes\n"),
    writeFile(join(beta, "beta-only.ts"), "export const beta = 1;\n"),
    writeFile(join(beta, ".env"), "BETA_SECRET=1\n"),
    writeFile(join(outside, "secret-alpha.txt"), "outside secret\n"),
    writeFile(join(home, "penguin.json"), JSON.stringify(config)),
  ]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const store = {
    activeProjectId: "alpha",
    projects: [
      { id: "alpha", name: "Alpha", workspace: alpha, sources: [] },
      { id: "beta", name: "Beta", workspace: beta, sources: [] },
    ],
  };
  const { url, server } = await startDesktop({ cwd: alpha, preferences: { ...profile(store), ...preferenceOverrides } });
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
    root, home, alpha, beta, outside, origin, headers,
    get: (path, expected = 200) => request(path, "GET", undefined, expected),
    put: (path, body, expected = 200) => request(path, "PUT", body, expected),
    request,
  };
}

async function seedThread({ home, workspace, projectId, title, prompt, reply, tags, pinned, archived }) {
  const session = await createSession({ workspace, model: "m", penguinHome: home, title, projectId });
  if (prompt !== undefined) await appendSessionEvent(session, { type: "user", role: "user", content: prompt });
  if (reply !== undefined) await appendSessionEvent(session, { type: "assistant", role: "assistant", content: reply });
  if (tags || pinned) await updateThreadMetadata(session, { ...(tags ? { tags } : {}), ...(pinned ? { pinned } : {}) });
  if (archived) await archiveThread({ id: session.id, archived: true, penguinHome: home });
  return session;
}

async function replacePreview(session, preview) {
  const raw = await readFile(session.filePath, "utf8");
  const lines = raw.split("\n");
  const header = JSON.parse(lines[0]);
  header.preview = preview;
  lines[0] = JSON.stringify(header);
  await writeFile(session.filePath, lines.join("\n"));
}

const groupsByKind = (body) => Object.fromEntries(body.groups.map((group) => [group.kind, group]));
const badRequest = (parameter) => (error) => error.status === 400 && error.code === "invalid_parameter" &&
  (parameter === undefined || error.details?.parameter === parameter);

test("search request parsing, ranking helpers and the settings catalog", () => {
  const parsed = parseSearchRequest(new URLSearchParams(
    "q=%20%20Penguin%20%20Release%20%20&kinds=settings,threads,settings&limit=5&projectId=alpha"));
  assert.equal(parsed.query, "Penguin  Release");
  assert.deepEqual(parsed.terms, ["penguin", "release"]);
  assert.deepEqual(parsed.kinds, ["threads", "settings"]);
  assert.equal(parsed.limit, 5);
  assert.equal(parsed.projectId, "alpha");
  assert.equal(parseSearchRequest(new URLSearchParams("query=needle")).query, "needle");
  const defaults = parseSearchRequest(new URLSearchParams(""));
  assert.equal(defaults.query, "");
  assert.deepEqual(defaults.kinds, [...SEARCH_KINDS]);
  assert.equal(defaults.limit, 8);
  assert.equal(defaults.projectId, undefined);
  assert.deepEqual(parseSearchRequest(new URLSearchParams("kinds=")).kinds, [...SEARCH_KINDS]);
  assert.deepEqual(parseSearchRequest(new URLSearchParams("q=a a b c d e f g h i")).terms,
    ["a", "b", "c", "d", "e", "f", "g", "h"]);

  assert.throws(() => parseSearchRequest(new URLSearchParams(`q=${"x".repeat(201)}`)), badRequest("q"));
  assert.throws(() => parseSearchRequest(new URLSearchParams("q=a%00b")), badRequest("q"));
  assert.throws(() => parseSearchRequest(new URLSearchParams("q=a%0Ab")), badRequest("q"));
  assert.throws(() => parseSearchRequest(new URLSearchParams("q=a%7Fb")), badRequest("q"));
  assert.throws(() => parseSearchRequest(new URLSearchParams("kinds=threads,bogus")), badRequest("kinds"));
  assert.throws(() => parseSearchRequest(new URLSearchParams("kinds=" + Array(SEARCH_KINDS.length * 2 + 1).fill("threads").join(","))),
    badRequest("kinds"));
  for (const limit of ["0", "51", "-1", "1.5", "abc"]) {
    assert.throws(() => parseSearchRequest(new URLSearchParams(`limit=${limit}`)), badRequest("limit"), limit);
  }
  assert.throws(() => parseSearchRequest(new URLSearchParams("projectId=../alpha")), badRequest("projectId"));
  assert.throws(() => parseSearchRequest(new URLSearchParams("projectId=bad%20id")), badRequest("projectId"));

  assert.equal(scoreMatch([], "anything"), 1);
  assert.equal(scoreMatch(["penguin"], "penguin"), 110);
  assert.ok(scoreMatch(["penguin"], "penguin") > scoreMatch(["penguin"], "my penguin"));
  assert.ok(scoreMatch(["penguin"], "my penguin") > scoreMatch(["penguin"], "x", ["penguin"]));
  assert.equal(scoreMatch(["penguin"], "release", ["penguin release"]), 8);
  assert.equal(scoreMatch(["penguin", "release"], "penguin"), 0);
  assert.ok(scoreFile(["penguin"], "penguin.ts") > scoreFile(["penguin"], "src/penguin.ts"));
  assert.equal(scoreFile(["zzz"], "src/penguin.ts"), 0);

  for (const query of ["../outside", "foo/../bar", "..\\outside", "/etc/passwd", "~/secret", "C:\\Windows", "\\\\server\\share"]) {
    assert.equal(isTraversalQuery(query), true, query);
  }
  for (const query of ["src/penguin.ts", "penguin", "a..b", "..hidden"]) {
    assert.equal(isTraversalQuery(query), false, query);
  }

  const settings = searchSettings(["theme"], 5);
  assert.equal(settings.kind, "settings");
  assert.equal(settings.items[0].id, "settings:interface:theme");
  assert.equal(settings.items[0].label, "Theme");
  assert.equal(settings.items[0].sublabel, "Settings › Interface");
  assert.deepEqual(settings.items[0].payload, { view: "settings", settingsSection: "interface", anchor: "theme" });
  assert.ok(SETTINGS_CATALOG.length > 8);
  for (const entry of SETTINGS_CATALOG) {
    assert.match(entry.section, /^[a-z][a-z0-9-]{0,47}$/);
    if (entry.anchor) assert.match(entry.anchor, /^[a-z0-9-]+$/);
  }
});

test("search returns grouped results, scopes projects, filters files and redacts snippets", { timeout: 30_000 }, async (t) => {
  const { home, alpha, beta, get } = await fixture(t);
  const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  const pinned = await seedThread({ home, workspace: alpha, projectId: "alpha",
    title: "Penguin release checklist", prompt: "Prepare penguin release", tags: ["release"], pinned: true });
  const second = await seedThread({ home, workspace: alpha, projectId: "alpha",
    title: "Release notes", prompt: "Write penguin release notes" });
  const archived = await seedThread({ home, workspace: alpha, projectId: "alpha",
    title: "Penguin archive", prompt: "old penguin", archived: true });
  const previewHit = await seedThread({ home, workspace: alpha, projectId: "alpha",
    title: "Deploy notes", prompt: "placeholder", reply: "done" });
  await replacePreview(previewHit, { firstPrompt: `Use token ${secret} during needle rollout`, lastMessage: "done" });
  const betaThread = await seedThread({ home, workspace: beta, projectId: "beta",
    title: "Penguin beta only", prompt: "beta penguin" });

  const all = await get("/api/search?q=penguin");
  assert.equal(all.query, "penguin");
  assert.equal(all.projectId, "alpha");
  assert.deepEqual(all.groups.map((group) => group.kind), [...SEARCH_KINDS]);
  assert.equal(all.truncated, all.groups.some((group) => group.truncated));
  for (const group of all.groups) {
    assert.deepEqual(Object.keys(group).sort(), ["items", "kind", "total", "truncated"]);
    assert.ok(Array.isArray(group.items));
    assert.ok(Number.isInteger(group.total) && group.total >= group.items.length);
    assert.equal(typeof group.truncated, "boolean");
    for (const item of group.items) {
      assert.equal(typeof item.id, "string");
      assert.equal(typeof item.label, "string");
      assert.equal(typeof item.payload, "object");
    }
  }
  const groups = groupsByKind(all);
  const threadItems = groups.threads.items;
  assert.equal(threadItems[0].id, `thread:${pinned.id}`);
  assert.deepEqual([threadItems[0].sublabel, threadItems[0].icon], ["Pinned", "i-pin"]);
  assert.equal(threadItems[0].payload.view, "chat");
  assert.equal(threadItems[0].payload.chatId, pinned.id);
  assert.equal(threadItems[0].payload.projectId, "alpha");
  assert.equal(threadItems[0].payload.matchField, "title");
  const archivedItem = threadItems.find((item) => item.id === `thread:${archived.id}`);
  assert.ok(archivedItem);
  assert.deepEqual([archivedItem.sublabel, archivedItem.icon, archivedItem.payload.archived], ["Archived", "i-archive", true]);
  assert.ok(threadItems.some((item) => item.id === `thread:${second.id}`));
  assert.ok(!threadItems.some((item) => item.id === `thread:${betaThread.id}`));
  assert.ok(!threadItems.some((item) => item.id === `thread:${previewHit.id}`));

  assert.deepEqual(groups.files.items.map((item) => ({
    id: item.id, label: item.label, sublabel: item.sublabel, icon: item.icon, payload: item.payload,
  })), [{
    id: "file:src/penguin.ts", label: "penguin.ts", sublabel: "src", icon: "i-file",
    payload: { workbenchTab: "files", filePath: "src/penguin.ts", projectId: "alpha" },
  }]);
  assert.ok(!JSON.stringify(all).includes("FILE-CONTENT-SECRET"));

  // Requested kind filtering keeps the canonical order, and limit/truncation applies per group.
  const filtered = await get("/api/search?q=penguin&projectId=alpha&kinds=settings,threads&limit=1");
  assert.deepEqual(filtered.groups.map((group) => group.kind), ["threads", "settings"]);
  assert.equal(filtered.groups[0].items.length, 1);
  assert.ok(filtered.groups[0].total >= 3);
  assert.equal(filtered.groups[0].truncated, true);
  assert.equal(filtered.truncated, true);

  const commandSearch = await get("/api/search?q=plan&projectId=alpha&kinds=commands&limit=5");
  const plan = commandSearch.groups[0].items.find((item) => item.payload.command === "plan");
  assert.ok(plan);
  assert.equal(plan.label, "/plan");
  assert.equal(plan.icon, "i-terminal");
  assert.deepEqual(plan.payload, { command: "plan", kind: "plan", requiresSession: false });

  const settings = await get("/api/search?q=&projectId=alpha&kinds=settings&limit=8");
  assert.equal(settings.query, "");
  assert.equal(settings.groups[0].items.length, 8);
  assert.equal(settings.groups[0].total, SETTINGS_CATALOG.length);
  assert.equal(settings.groups[0].truncated, true);
  assert.equal(settings.truncated, true);
  const allSettings = await get("/api/search?q=&projectId=alpha&kinds=settings&limit=50");
  assert.equal(allSettings.groups[0].items.length, SETTINGS_CATALOG.length);
  assert.equal(allSettings.groups[0].truncated, false);

  const integrations = await get("/api/search?q=guide&projectId=alpha&kinds=integrations&limit=5");
  const guide = integrations.groups[0].items.find((item) => item.payload.integrationId === "skill:guide");
  assert.deepEqual([guide.label, guide.sublabel, guide.icon], ["Guide", "Skill · Active", "i-skills"]);
  assert.deepEqual(guide.payload, { view: "skills", integrationId: "skill:guide", status: "active" });
  const docs = await get("/api/search?q=docs&projectId=alpha&kinds=integrations&limit=5");
  assert.deepEqual(docs.groups[0].items[0].payload, { view: "mcp", integrationId: "mcp:docs-server", status: "active" });
  const hookSearch = await get("/api/search?q=secret-hook-command&projectId=alpha&kinds=integrations");
  assert.deepEqual([hookSearch.groups[0].items.length, hookSearch.groups[0].total], [0, 0]);
  const hookMatches = await get("/api/search?q=pre_tool&projectId=alpha&kinds=integrations");
  const hookItem = hookMatches.groups[0].items.find((item) => item.payload.integrationId.startsWith("hook:"));
  assert.ok(hookItem);
  assert.equal(hookItem.label, "pre_tool");
  assert.equal(hookItem.payload.status, "active");
  assert.ok(!JSON.stringify(hookItem).includes("secret-hook-command"));

  // Project scoping: files, threads and commands follow the requested project.
  const betaResult = await get("/api/search?q=penguin&projectId=beta");
  const betaGroups = groupsByKind(betaResult);
  assert.deepEqual(betaGroups.threads.items.map((item) => item.payload.chatId), [betaThread.id]);
  assert.deepEqual(betaGroups.files.items, []);
  const betaFiles = await get("/api/search?q=beta&projectId=beta&kinds=files");
  assert.equal(betaFiles.groups[0].items[0].payload.filePath, "beta-only.ts");
  const alphaBetaFiles = await get("/api/search?q=beta&projectId=alpha&kinds=files");
  assert.deepEqual(alphaBetaFiles.groups[0].items, []);

  // Thread preview snippet is redacted, and file search never returns file contents.
  const needle = await get("/api/search?q=needle&projectId=alpha&kinds=threads");
  const needleItem = needle.groups[0].items.find((item) => item.payload.chatId === previewHit.id);
  assert.ok(needleItem);
  assert.equal(needleItem.payload.matchField, "firstPrompt");
  assert.match(needleItem.snippet, /needle/);
  assert.match(needleItem.snippet, /\[redacted\]/);
  assert.ok(!needleItem.snippet.includes(secret));
  assert.ok(!JSON.stringify(needle).includes(secret));

  // Stored session titles can contain a credential too; search labels redact them as well.
  const secretTitle = await seedThread({ home, workspace: alpha, projectId: "alpha",
    title: `Token ${secret} rollout`, prompt: "title-only" });
  const titleHits = await get("/api/search?q=token&projectId=alpha&kinds=threads");
  const titleItem = titleHits.groups[0].items.find((item) => item.payload.chatId === secretTitle.id);
  assert.ok(titleItem);
  assert.match(titleItem.label, /\[redacted\]/);
  assert.ok(!titleItem.label.includes(secret));
  assert.ok(!JSON.stringify(titleHits).includes(secret));

  // Empty query returns no files; traversal queries never list anything.
  const emptyFiles = await get("/api/search?q=&projectId=alpha&kinds=files");
  assert.deepEqual([emptyFiles.groups[0].items, emptyFiles.groups[0].total, emptyFiles.groups[0].truncated],
    [[], 0, false]);
  for (const query of ["../outside", "/etc/passwd", "~/secret", "C:\\Windows\\win.ini", "foo/../bar", "..\\outside"]) {
    const data = await get(`/api/search?kinds=files&projectId=alpha&q=${encodeURIComponent(query)}`);
    const files = data.groups[0];
    assert.deepEqual([files.items.length, files.total, files.truncated, files.error], [0, 0, false, undefined], query);
  }
  const outsideName = await get("/api/search?kinds=files&projectId=alpha&q=secret-alpha");
  assert.deepEqual(outsideName.groups[0].items, []);

  // .env variants are filtered from the file index; .env.example stays visible.
  const envFiles = await get("/api/search?kinds=files&projectId=alpha&q=env&limit=50");
  const envLabels = envFiles.groups[0].items.map((item) => item.label).sort();
  assert.deepEqual(envLabels, [".env.example", "env-notes.txt"]);
  assert.ok(!envFiles.groups[0].items.some((item) => item.payload.filePath === ".env" || item.payload.filePath === ".env.local"));
  assert.ok(!JSON.stringify(envFiles).includes("ALPHA_SECRET"));
  assert.ok(!JSON.stringify(envFiles).includes("LOCAL_SECRET"));
});

test("search rejects invalid parameters and reports unavailable sources", { timeout: 30_000 }, async (t) => {
  const { alpha, get } = await fixture(t);
  const cases = [
    [`/api/search?q=${"x".repeat(201)}`, "q"],
    ["/api/search?q=a%00b", "q"],
    ["/api/search?q=a%0Ab", "q"],
    ["/api/search?kinds=threads,bogus", "kinds"],
    ["/api/search?limit=0", "limit"],
    ["/api/search?limit=51", "limit"],
    ["/api/search?limit=1.5", "limit"],
    ["/api/search?limit=abc", "limit"],
    ["/api/search?projectId=../alpha", "projectId"],
    ["/api/search?projectId=bad%20id", "projectId"],
  ];
  for (const [path, parameter] of cases) {
    const body = await get(path, 400);
    assert.equal(body.code, "invalid_parameter", path);
    assert.equal(body.details?.parameter, parameter, path);
  }
  const missing = await get("/api/search?q=x&projectId=missing", 404);
  assert.equal(missing.code, undefined);
  assert.match(missing.error, /Project not found/);
  // 200 characters is the inclusive boundary.
  assert.equal((await get(`/api/search?q=${"x".repeat(200)}&kinds=settings`)).query.length, 200);

  // A source that fails is reported per group without failing the others.
  await mkdir(join(alpha, ".penguin"), { recursive: true });
  await writeFile(join(alpha, ".penguin", "settings.json"), "{broken json");
  const partial = await get("/api/search?q=theme&projectId=alpha&kinds=files,settings");
  const groups = groupsByKind(partial);
  assert.deepEqual([groups.files.kind, groups.files.items, groups.files.total, groups.files.truncated, groups.files.error],
    ["files", [], 0, false, "unavailable"]);
  assert.equal(groups.settings.error, undefined);
  assert.ok(groups.settings.items.some((item) => item.id === "settings:interface:theme"));
  assert.deepEqual(groups.settings.items[0].payload, { view: "settings", settingsSection: "interface", anchor: "theme" });
});

test("view-state API validates, drops unknown fields, persists owner-only and survives a damaged file", { timeout: 30_000 }, async (t) => {
  const { home, get, put } = await fixture(t);
  const initial = await get("/api/view-state");
  assert.deepEqual(initial, {
    projectId: "alpha", view: null, chatId: null, settingsSection: null, workbenchTab: null, filePath: null, updatedAt: null,
  });
  assert.deepEqual(await get("/api/view-state?projectId=beta"), { ...initial, projectId: "beta" });

  const saved = await put("/api/view-state?projectId=alpha", {
    view: "chat", chatId: "chat-123", settingsSection: "models", workbenchTab: "files", filePath: "src\\penguin.ts",
    unknownField: "drop me", updatedAt: "2000-01-01T00:00:00.000Z",
  });
  assert.equal(saved.projectId, "alpha");
  assert.equal(saved.view, "chat");
  assert.equal(saved.chatId, "chat-123");
  assert.equal(saved.settingsSection, "models");
  assert.equal(saved.workbenchTab, "files");
  assert.equal(saved.filePath, "src/penguin.ts");
  assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);
  assert.ok(Date.parse(saved.updatedAt) > Date.parse("2020-01-01T00:00:00.000Z"));
  assert.equal("unknownField" in saved, false);
  assert.deepEqual(await get("/api/view-state?projectId=alpha"), saved);

  // Persisted atomically, owner-only, with no temporary files left behind.
  const file = join(home, "desktop-ui-state.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.viewStates.alpha, {
    view: "chat", chatId: "chat-123", settingsSection: "models", workbenchTab: "files",
    filePath: "src/penguin.ts", updatedAt: saved.updatedAt,
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await readdir(home)).some((name) => name.endsWith(".tmp")), false);
  assert.deepEqual(await new UiStateStore(home).viewState("alpha"), stored.viewStates.alpha);

  // Body projectId may identify the project, must match the query, and must be a string.
  const byBody = await put("/api/view-state", { projectId: "beta", view: "workspace", workbenchTab: "changes" });
  assert.equal(byBody.projectId, "beta");
  assert.deepEqual([byBody.view, byBody.workbenchTab, byBody.chatId, byBody.settingsSection, byBody.filePath],
    ["workspace", "changes", null, null, null]);
  assert.deepEqual(await get("/api/view-state?projectId=beta"), byBody);
  const matching = await put("/api/view-state?projectId=beta", { projectId: "beta", view: "settings", settingsSection: "interface" });
  assert.equal(matching.projectId, "beta");
  const mismatch = await put("/api/view-state?projectId=alpha", { projectId: "beta", view: "chat" }, 400);
  assert.equal(mismatch.code, "invalid_parameter");
  assert.deepEqual(mismatch.details, { parameter: "projectId" });
  const nonString = await put("/api/view-state?projectId=alpha", { projectId: 123, view: "chat" }, 400);
  assert.deepEqual(nonString.details, { parameter: "projectId" });
  assert.equal((await get("/api/view-state?projectId=alpha")).chatId, "chat-123");
  await put("/api/view-state?projectId=missing", { view: "chat" }, 404);
  await get("/api/view-state?projectId=missing", 404);

  // Nulls and empty paths reset fields; unknown fields alone are accepted and dropped.
  const reset = await put("/api/view-state?projectId=alpha", {
    view: null, chatId: null, settingsSection: null, workbenchTab: null, filePath: "",
  });
  assert.deepEqual([reset.view, reset.chatId, reset.settingsSection, reset.workbenchTab, reset.filePath],
    [null, null, null, null, null]);
  const unknownOnly = await put("/api/view-state?projectId=alpha", { mysterious: true });
  assert.equal(unknownOnly.view, null);
  assert.match(unknownOnly.updatedAt, /Z$/);
  const arrayBody = await put("/api/view-state?projectId=alpha", [], 400);
  assert.equal(arrayBody.code, undefined);

  for (const [field, value, parameter] of [
    ["view", "Chat", "view"], ["view", "1chat", "view"], ["view", "a".repeat(49), "view"],
    ["settingsSection", "Bad", "settingsSection"], ["workbenchTab", "bad_tab", "workbenchTab"],
    ["chatId", "bad id", "chatId"], ["chatId", "chat_1", "chatId"], ["chatId", 42, "chatId"],
    ["filePath", "/etc/passwd", "filePath"], ["filePath", "C:\\Windows\\a", "filePath"],
    ["filePath", "src/../secret", "filePath"], ["filePath", "./src/a.ts", "filePath"],
    ["filePath", "..\\secret", "filePath"], ["filePath", "bad\u0001name", "filePath"],
    ["filePath", "a".repeat(1025), "filePath"], ["filePath", 42, "filePath"],
  ]) {
    const body = await put("/api/view-state?projectId=alpha", { [field]: value }, 400);
    assert.equal(body.code, "invalid_parameter", `${field}=${String(value).slice(0, 20)}`);
    assert.equal(body.details?.parameter, parameter, `${field}=${String(value).slice(0, 20)}`);
  }

  // A damaged file reads as empty, and the next write repairs it.
  await writeFile(file, "{not json");
  assert.deepEqual(await get("/api/view-state?projectId=alpha"), initial);
  const onboarding = await get("/api/onboarding");
  assert.deepEqual([onboarding.completedSteps, onboarding.dismissed], [[], false]);
  const repaired = await put("/api/view-state?projectId=alpha", { view: "chat", chatId: "chat-123" });
  assert.equal(repaired.view, "chat");
  assert.equal(JSON.parse(await readFile(file, "utf8")).viewStates.alpha.view, "chat");

  // Valid JSON with damaged entries drops only the invalid entries.
  await writeFile(file, JSON.stringify({
    version: 1,
    viewStates: {
      alpha: { view: "Bad View" },
      beta: { view: "workspace", filePath: "src/penguin.ts", updatedAt: "2026-01-01T00:00:00.000Z", extra: true },
    },
    onboarding: { completedSteps: ["ok", "Not Valid"], dismissed: true },
  }));
  assert.deepEqual(await get("/api/view-state?projectId=alpha"), initial);
  const beta = await get("/api/view-state?projectId=beta");
  assert.equal(beta.view, "workspace");
  assert.equal(beta.filePath, "src/penguin.ts");
  assert.equal(beta.updatedAt, "2026-01-01T00:00:00.000Z");
  assert.equal("extra" in beta, false);
  const damagedOnboarding = await get("/api/onboarding");
  assert.deepEqual([damagedOnboarding.completedSteps, damagedOnboarding.dismissed],
    [[], true]);
});

test("UiStateStore keeps state owner-only, bounded to 256 projects and safe under concurrent writes", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-ui-state-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "nested-home");
  const store = new UiStateStore(home);
  const now = new Date("2026-02-03T04:05:06.000Z");
  const saved = await store.saveViewState("alpha", {
    view: "chat", chatId: "chat-1", settingsSection: "models", workbenchTab: "files", filePath: "src/a.ts",
    unknown: "dropped", updatedAt: "1999-01-01T00:00:00.000Z",
  }, now);
  assert.deepEqual(saved, {
    view: "chat", chatId: "chat-1", settingsSection: "models", workbenchTab: "files", filePath: "src/a.ts",
    updatedAt: now.toISOString(),
  });
  const file = join(home, "desktop-ui-state.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  assert.deepEqual(await store.viewState("alpha"), saved);
  assert.deepEqual(await store.viewState("missing"), EMPTY_VIEW_STATE);
  assert.deepEqual(await store.onboarding(), { completedSteps: [], dismissed: false });

  // Concurrent saves for different projects are both kept.
  await Promise.all([
    store.saveViewState("beta", { view: "settings" }),
    store.saveViewState("gamma", { view: "workspace" }),
  ]);
  const afterConcurrent = await store.read();
  assert.equal(afterConcurrent.viewStates.beta.view, "settings");
  assert.equal(afterConcurrent.viewStates.gamma.view, "workspace");
  assert.equal(afterConcurrent.viewStates.alpha.view, "chat");

  // Damaged JSON reads as empty.
  await writeFile(file, "{broken");
  assert.deepEqual(await store.read(), {
    version: 1, viewStates: {}, onboarding: { completedSteps: [], dismissed: false },
  });
  assert.deepEqual(await store.viewState("alpha"), EMPTY_VIEW_STATE);

  // Invalid entries and fields are dropped or sanitized on read.
  await writeFile(file, JSON.stringify({
    version: 1,
    viewStates: {
      "@bad": { view: "chat" },
      alpha: { view: "Chat" },
      beta: { view: "workspace", filePath: "a.ts", updatedAt: "not-a-date", extra: 1 },
    },
    onboarding: { completedSteps: ["project", "Bad!"], dismissed: true, completedAt: "bad", updatedAt: "also bad" },
  }));
  const sanitized = await store.read();
  assert.deepEqual(Object.keys(sanitized.viewStates), ["beta"]);
  assert.deepEqual(sanitized.viewStates.beta, {
    view: "workspace", chatId: null, settingsSection: null, workbenchTab: null, filePath: "a.ts", updatedAt: null,
  });
  assert.deepEqual(sanitized.onboarding, { completedSteps: [], dismissed: true });

  // Reading a large file keeps at most 256 valid projects.
  const many = {};
  for (let index = 0; index < 300; index++) {
    const id = `p${String(index).padStart(3, "0")}`;
    many[id] = { view: "chat", chatId: null, settingsSection: null, workbenchTab: null, filePath: null,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() };
  }
  await writeFile(file, JSON.stringify({ version: 1, viewStates: many, onboarding: { completedSteps: [], dismissed: false } }));
  const bounded = await store.read();
  assert.equal(Object.keys(bounded.viewStates).length, UI_STATE_LIMITS.projects);
  assert.ok("p000" in bounded.viewStates);
  assert.ok("p255" in bounded.viewStates);
  assert.ok(!("p256" in bounded.viewStates));

  // Saving one more project drops the least recently updated one.
  const evictHome = join(root, "evict-home");
  const evictStore = new UiStateStore(evictHome);
  await mkdir(evictHome, { recursive: true });
  const seeded = {};
  for (let index = 0; index < UI_STATE_LIMITS.projects; index++) {
    const id = `p${String(index).padStart(3, "0")}`;
    seeded[id] = { view: "chat", chatId: null, settingsSection: null, workbenchTab: null, filePath: null,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() };
  }
  await writeFile(join(evictHome, "desktop-ui-state.json"),
    JSON.stringify({ version: 1, viewStates: seeded, onboarding: { completedSteps: [], dismissed: false } }));
  await evictStore.saveViewState("fresh", { view: "workspace" }, new Date("2026-03-01T00:00:00.000Z"));
  const evicted = await evictStore.read();
  assert.equal(Object.keys(evicted.viewStates).length, UI_STATE_LIMITS.projects);
  assert.ok(!("p000" in evicted.viewStates));
  assert.ok("p001" in evicted.viewStates);
  assert.ok("p255" in evicted.viewStates);
  assert.equal(evicted.viewStates.fresh.view, "workspace");

  // Validation helpers keep their documented boundaries.
  assert.equal(normalizeViewFilePath(""), null);
  assert.equal(normalizeViewFilePath(null), null);
  assert.equal(normalizeViewFilePath("src//a\\b.ts"), "src/a/b.ts");
  assert.throws(() => normalizeViewFilePath("a/../b"), { status: 400, code: "invalid_parameter" });
  const validated = validateViewState({ view: "chat", extra: "x", updatedAt: "bad" }, now);
  assert.deepEqual(validated, {
    view: "chat", chatId: null, settingsSection: null, workbenchTab: null, filePath: null, updatedAt: now.toISOString(),
  });

  // A strict read before a write surfaces non-ENOENT errors instead of replacing saved state with an empty file.
  const strictHome = join(root, "strict-home");
  const strictFile = join(strictHome, "desktop-ui-state.json");
  await mkdir(strictFile, { recursive: true });
  const strictStore = new UiStateStore(strictHome);
  assert.deepEqual(await strictStore.read(), { version: 1, viewStates: {}, onboarding: { completedSteps: [], dismissed: false } });
  await assert.rejects(() => strictStore.read({ strict: true }), error => error?.code === "EISDIR");
  await assert.rejects(() => strictStore.saveViewState("alpha", { view: "chat" }), error => error?.code === "EISDIR");
  assert.equal((await stat(strictFile)).isDirectory(), true);
  assert.equal((await readdir(strictHome)).some(name => name.endsWith(".tmp")), false);
});

test("search stops on client disconnect and bounds slow sources by the time budget", { timeout: 30_000 }, async (t) => {
  let oauthCalls = 0;
  const { origin, headers, get } = await fixture(t, DEFAULT_CONFIG, {
    mcpOAuth: () => { oauthCalls++; return new Promise(() => {}); },
  });
  // A client disconnect while a source is slow must not leave the endpoint stuck.
  const controller = new AbortController();
  const pending = fetch(`${origin}/api/search?q=docs&kinds=integrations,settings`, {
    headers, signal: controller.signal,
  });
  for (let attempt = 0; attempt < 100 && oauthCalls === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(oauthCalls > 0, "slow search source started");
  controller.abort();
  await assert.rejects(pending, error => error?.name === "AbortError");
  const quick = await get("/api/search?q=theme&kinds=settings");
  assert.equal(quick.groups[0].items[0].id, "settings:interface:theme");

  // A source slower than its budget is reported unavailable; the other sources still answer.
  const started = Date.now();
  const budgeted = await get("/api/search?q=theme&kinds=integrations,settings");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 3500 && elapsed < 9000, `search budget elapsed ${elapsed}ms`);
  const groups = groupsByKind(budgeted);
  assert.deepEqual([groups.integrations.items, groups.integrations.total, groups.integrations.truncated, groups.integrations.error],
    [[], 0, false, "unavailable"]);
  assert.equal(groups.settings.error, undefined);
  assert.ok(groups.settings.items.some((item) => item.id === "settings:interface:theme"));
});

test("thread search stops between files when its abort signal fires", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-search-abort-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = await createSession({ workspace, model: "m", penguinHome: home, title: "Abort target", projectId: "alpha" });
  await appendSessionEvent(session, { type: "user", role: "user", content: "hello" });
  const controller = new AbortController();
  const reason = new Error("stop search");
  const pending = searchThreads({
    penguinHome: home, projects: [{ id: "alpha", workspace }], projectId: "alpha", query: "abort", signal: controller.signal,
  });
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
});

test("thread search reads only the session header of a huge transcript", { timeout: 30_000 }, async (t) => {
  const { home, alpha, get } = await fixture(t);
  const session = await seedThread({ home, workspace: alpha, projectId: "alpha", title: "Sparse header", prompt: "placeholder" });
  await replacePreview(session, { firstPrompt: "header needle only", lastMessage: "done" });
  // Extend the file beyond Node's maximum string length with a sparse hole: a full readFile cannot succeed.
  await truncate(session.filePath, 600 * 1024 * 1024);
  assert.ok((await stat(session.filePath)).size > 500 * 1024 * 1024);
  const hits = await get("/api/search?q=needle&projectId=alpha&kinds=threads");
  const item = hits.groups[0].items.find((entry) => entry.payload.chatId === session.id);
  assert.ok(item, "session header was found without reading the whole file");
  assert.match(item.snippet, /needle/);
});

test("search finds words inside earlier messages, redacted, in the project only", { timeout: 30_000 }, async (t) => {
  const { home, alpha, beta, get } = await fixture(t);
  const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  const decided = await seedThread({ home, workspace: alpha, projectId: "alpha", title: "Storage plan", prompt: "Which table layout?",
    reply: `We decided on zebra tables. Token ${secret} stays out.` });
  await appendSessionEvent(decided, { type: "user", role: "user", content: "Thanks, now the docs" });
  await appendSessionEvent(decided, { type: "assistant", role: "assistant", content: "Docs are done." });
  await seedThread({ home, workspace: beta, projectId: "beta", title: "Other", prompt: "zebra tables elsewhere" });

  const found = await get("/api/search?q=zebra&projectId=alpha&kinds=messages");
  assert.deepEqual(found.groups.map((group) => group.kind), ["messages"]);
  const [item] = found.groups[0].items;
  assert.equal(found.groups[0].items.length, 1);
  assert.equal(item.label, "Storage plan");
  assert.equal(item.sublabel, "Agent");
  assert.match(item.snippet, /zebra tables/);
  assert.match(item.snippet, /\[redacted\]/);
  assert.ok(!JSON.stringify(found).includes(secret));
  assert.equal(item.payload.view, "chat");
  assert.equal(item.payload.chatId, decided.id);
  assert.equal(typeof item.payload.eventIndex, "number");

  // The title-only thread search does not see it; short queries do not open chat files.
  const threads = await get("/api/search?q=zebra&projectId=alpha&kinds=threads");
  assert.ok(!threads.groups[0].items.some((entry) => entry.payload.chatId === decided.id));
  const short = await get("/api/search?q=ze&projectId=alpha&kinds=messages");
  assert.deepEqual([short.groups[0].items.length, short.groups[0].total], [0, 0]);
});
