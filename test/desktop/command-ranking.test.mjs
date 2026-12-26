import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";
import { updateThreadMetadata } from "../../src/sessions/threads.ts";
import { isTitleHit, keepSelection, orderGroups } from "../../src/desktop/command-ranking.ts";

const rows = (...ids) => ids.map(id => ({ id }));
const group = (kind, ...ids) => [kind, rows(...ids)];

test("isTitleHit matches every word of the query in the title only, ignoring case", () => {
  assert.equal(isTitleHit("Deploy Checklist", "deploy"), true);
  assert.equal(isTitleHit("Deploy Checklist", "CHECKLIST deploy"), true);
  assert.equal(isTitleHit("Deploy Checklist", "dep check"), true, "every word may match inside a word");
  assert.equal(isTitleHit("Deploy Checklist", "production"), false, "tags are not part of the title");
  assert.equal(isTitleHit("Deploy Checklist", "deploy production"), false);
  assert.equal(isTitleHit("Deploy Checklist", ""), false);
  assert.equal(isTitleHit("Deploy Checklist", "   "), false);
  assert.equal(isTitleHit("", "deploy"), false);
});

test("orderGroups puts chat titles first and orders the remaining groups, empty query shows only commands and chats", () => {
  const all = new Map([
    group("projects", "project-1"),
    group("integrations", "integration-1"),
    group("settings", "setting-1"),
    group("files", "file-1"),
    group("messages", "message-1"),
    group("chats", "chat-1"),
    group("commands", "command-1"),
    group("live", "live-1"),
    group("chat-titles", "title-1"),
  ]);
  assert.deepEqual(orderGroups(all).map(item => item.kind),
    ["chat-titles", "live", "commands", "chats", "messages", "files", "settings", "integrations", "projects"]);
  // With groups in between, chats gets its own "Other chats" heading.
  assert.deepEqual(orderGroups(all).map(item => [item.kind, item.heading]), [
    ["chat-titles", "Chats"], ["live", "Runs and approvals"], ["commands", "Commands"], ["chats", "Other chats"],
    ["messages", "Messages"], ["files", "Files"], ["settings", "Settings"], ["integrations", "Integrations"],
    ["projects", "Projects"],
  ]);
  assert.ok(orderGroups(all).findIndex(item => item.kind === "messages") <
    orderGroups(all).findIndex(item => item.kind === "files"), "messages come before files");

  // An empty query shows commands and chats only, in that order.
  assert.deepEqual(orderGroups(all, { emptyQuery: true }).map(item => [item.kind, item.heading, item.items]),
    [["commands", "Commands", rows("command-1")], ["chats", "Chats", rows("chat-1")]]);
  assert.deepEqual(orderGroups(new Map([group("settings", "setting-1")]), { emptyQuery: true }), []);
});

test("orderGroups merges adjacent chats into chat titles, keeps the first duplicate and leaves out empty groups", () => {
  const adjacent = new Map([
    group("chat-titles", "t1"),
    group("chats", "c1"),
    group("files", "f1"),
  ]);
  assert.deepEqual(orderGroups(adjacent).map(item => [item.kind, item.heading, item.items]), [
    ["chat-titles", "Chats", rows("t1", "c1")],
    ["files", "Files", rows("f1")],
  ]);

  // A row that is in several groups stays in the first one; a group emptied by that is left out.
  const overlapping = new Map([
    group("chat-titles", "same", "title-1"),
    group("chats", "same"),
    group("messages", "shared"),
    group("files", "shared", "file-1"),
  ]);
  assert.deepEqual(orderGroups(overlapping).map(item => [item.kind, item.items]), [
    ["chat-titles", rows("same", "title-1")],
    ["messages", rows("shared")],
    ["files", rows("file-1")],
  ]);

  // Without chat titles, chats keeps its normal heading and order.
  const noTitles = new Map([group("chats", "c1"), group("messages", "m1")]);
  assert.deepEqual(orderGroups(noTitles).map(item => [item.kind, item.heading]), [["chats", "Chats"], ["messages", "Messages"]]);
});

test("keepSelection keeps a moved row, otherwise picks the first row and handles an empty list", () => {
  const ids = ["alpha", "beta", "gamma"];
  assert.equal(keepSelection("beta", true, ids), 1);
  assert.equal(keepSelection("gamma", true, ids), 2);
  assert.equal(keepSelection("missing", true, ids), 0);
  assert.equal(keepSelection(null, true, ids), 0);
  // Not moved: a better match arriving late becomes the first row.
  assert.equal(keepSelection("beta", false, ids), 0);
  assert.equal(keepSelection("beta", true, []), -1);
  assert.equal(keepSelection(null, false, []), -1);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-command-ranking-")));
  const home = join(root, "home");
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  const removed = join(root, "removed");
  await Promise.all([mkdir(home), mkdir(alpha), mkdir(beta), mkdir(removed)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const projects = [
    { id: "alpha", name: "Alpha", workspace: alpha, sources: [] },
    { id: "beta", name: "Beta", workspace: beta, sources: [] },
  ];
  const { url, server } = await startDesktop({
    cwd: alpha,
    preferences: {
      get: () => ({ projects: structuredClone(projects), activeProjectId: "alpha" }),
      save: async () => {},
      key: async () => undefined,
      keyStorage: () => true,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin };
  async function get(path) {
    const response = await fetch(origin + path, { headers });
    const text = await response.text();
    assert.equal(response.status, 200, `GET ${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  }
  return { home, alpha, beta, removed, get };
}

test("cross-project search with allProjects=1 returns redacted title hits with true project IDs only", { timeout: 30_000 }, async (t) => {
  const { home, alpha, beta, removed, get } = await fixture(t);
  const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";

  const seed = (workspace, projectId, title) =>
    createSession({ workspace, penguinHome: home, model: "fixture", title, projectId });

  const alphaTitle = await seed(alpha, "alpha", `Zebra release checklist ${secret}`);
  const alphaPreview = await seed(alpha, "alpha", "Unrelated alpha");
  await appendSessionEvent(alphaPreview, { type: "user", role: "user", content: "zebra mentioned inside alpha" });
  const alphaTag = await seed(alpha, "alpha", "Unrelated alpha tag");
  await updateThreadMetadata(alphaTag, { tags: ["zebra"] });
  const betaTitle = await seed(beta, "beta", "Zebra migration notes");
  const betaPreview = await seed(beta, "beta", "Unrelated beta");
  await appendSessionEvent(betaPreview, { type: "user", role: "user", content: "zebra mentioned inside beta" });
  const removedTitle = await seed(removed, "removed-project", "Zebra removed project");

  // Default search without allProjects stays scoped to the requested project, including previews and tags.
  const alphaDefault = await get("/api/search?q=zebra&projectId=alpha&kinds=threads");
  const alphaItems = alphaDefault.groups[0].items;
  assert.deepEqual(new Set(alphaItems.map(item => item.payload.chatId)),
    new Set([alphaTitle.id, alphaPreview.id, alphaTag.id]));
  assert.equal(alphaItems.every(item => item.payload.projectId === "alpha"), true);
  const alphaPreviewItem = alphaItems.find(item => item.payload.chatId === alphaPreview.id);
  assert.equal(alphaPreviewItem.payload.matchField, "firstPrompt");
  assert.match(alphaPreviewItem.snippet, /zebra/i);
  const alphaTitleItem = alphaItems.find(item => item.payload.chatId === alphaTitle.id);
  assert.equal(alphaTitleItem.payload.matchField, "title");
  assert.match(alphaTitleItem.label, /\[redacted\]/);
  assert.ok(!alphaTitleItem.label.includes(secret));
  assert.ok(!JSON.stringify(alphaDefault).includes(secret));
  assert.equal(alphaItems.some(item => item.payload.chatId === betaTitle.id || item.payload.chatId === betaPreview.id), false);

  const betaDefault = await get("/api/search?q=zebra&projectId=beta&kinds=threads");
  const betaItems = betaDefault.groups[0].items;
  assert.deepEqual(new Set(betaItems.map(item => item.payload.chatId)), new Set([betaTitle.id, betaPreview.id]));
  assert.equal(betaItems.every(item => item.payload.projectId === "beta"), true);

  // allProjects=1 widens the threads source only, and only to titles of known projects.
  const cross = await get("/api/search?q=zebra&projectId=alpha&kinds=threads&allProjects=1");
  assert.equal(cross.query, "zebra");
  assert.equal(cross.projectId, "alpha");
  const items = cross.groups[0].items;
  assert.deepEqual(new Set(items.map(item => item.payload.chatId)), new Set([alphaTitle.id, betaTitle.id]));
  assert.equal(cross.groups[0].total, 2);
  for (const item of items) {
    assert.equal(item.payload.matchField, "title");
    assert.equal(Object.hasOwn(item, "snippet"), false, "title hits carry no snippet");
    assert.equal(item.payload.view, "chat");
  }
  const alphaCross = items.find(item => item.payload.chatId === alphaTitle.id);
  const betaCross = items.find(item => item.payload.chatId === betaTitle.id);
  assert.equal(alphaCross.payload.projectId, "alpha");
  assert.equal(betaCross.payload.projectId, "beta");
  assert.match(alphaCross.label, /\[redacted\]/);
  assert.ok(!alphaCross.label.includes(secret));
  assert.ok(!JSON.stringify(cross).includes(secret));
  assert.equal(items.some(item => item.payload.chatId === alphaPreview.id), false, "preview-only match is omitted");
  assert.equal(items.some(item => item.payload.chatId === alphaTag.id), false, "tag-only match is omitted");
  assert.equal(items.some(item => item.payload.chatId === betaPreview.id), false, "preview-only match is omitted");
  assert.equal(items.some(item => item.payload.chatId === removedTitle.id), false, "removed projects are omitted");

  // allProjects=0 is the same as no allProjects.
  const notCross = await get("/api/search?q=zebra&projectId=alpha&kinds=threads&allProjects=0");
  assert.deepEqual(new Set(notCross.groups[0].items.map(item => item.payload.chatId)),
    new Set([alphaTitle.id, alphaPreview.id, alphaTag.id]));
  assert.equal(notCross.groups[0].items.every(item => item.payload.projectId === "alpha"), true);

  // allProjects=true is accepted like allProjects=1 and returns the same titles.
  const crossTrue = await get("/api/search?q=zebra&projectId=alpha&kinds=threads&allProjects=true");
  assert.deepEqual(new Set(crossTrue.groups[0].items.map(item => item.payload.chatId)), new Set([alphaTitle.id, betaTitle.id]));
});
