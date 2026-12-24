// Files from outside the project in a chat with an external runtime (docs/ARCHITECTURE.md, "Composer attachments").
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { loadSession } from "../../src/sessions/index.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const git = (cwd, ...args) => promisify(execFile)("git", args, { cwd }).then(({ stdout }) => stdout);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const missing = (file) => access(file).then(() => false, () => true);

// Minimal Codex App Server: logs the input of every turn.
const peer = `import process from "node:process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.argv.find((arg) => arg.startsWith("--log=")).slice(6);
const emit = (message) => console.log(JSON.stringify(message));
const threadId = "codex-thread";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") emit({ id, result: {} });
  else if (method === "account/read") emit({ id, result: { account: { type: "chatgpt" } } });
  else if (method === "model/list") emit({ id, result: { data: [{ model: "fixture-codex", displayName: "Fixture", isDefault: true,
    inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }] } });
  else if (method === "thread/start" || method === "thread/resume") {
    const mode = params.permissions === "code-penguin-read-only" ? "readOnly" : "workspaceWrite";
    emit({ id, result: { thread: { id: threadId }, model: "fixture-codex", sandbox: { type: mode },
      ...(params.permissions ? { activePermissionProfile: { id: params.permissions }, runtimeWorkspaceRoots: params.runtimeWorkspaceRoots } : {}) } });
  } else if (method === "turn/start") {
    appendFileSync(log, JSON.stringify(params.input) + "\\n");
    emit({ id, result: { turn: { id: "turn-1" } } });
    emit({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
    if (params.input[0].text.startsWith("Wait")) continue;
    emit({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: "answer", delta: "Done." } });
    emit({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } });
  } else if (id !== undefined) emit({ id, result: {} });
}
`;

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-outside-")));
  const [home, workspace, outside, cache, bin] = ["home", "workspace", "outside", "cache", "bin"].map((name) => join(root, name));
  const log = join(root, "codex.log");
  await Promise.all([home, workspace, outside, cache, bin].map((folder) => mkdir(folder)));
  await writeFile(join(root, "peer.mjs"), peer);
  await writeFile(log, "");
  await writeFile(join(bin, "codex"), nodeLauncher(join(root, "peer.mjs"), `--log=${log}`), { mode: 0o700 });
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1 }));
  await git(workspace, "init", "-q");
  const old = Object.fromEntries(["PATH", "PENGUIN_HOME", "XDG_CACHE_HOME"].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { PATH: `${bin}:${old.PATH}`, PENGUIN_HOME: home, XDG_CACHE_HOME: cache });
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  const projects = [{ id: "fixture", workspace, name: "Fixture", sources: [] }];
  const { url, server } = await startDesktop({ cwd: workspace, preferences: { get: () => ({ projects, activeProjectId: "fixture" }) } });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const request = (path, body, method = body === undefined ? "GET" : "POST") => fetch(origin + path, {
    method, headers: { Origin: origin, "Content-Type": "application/json", "X-Penguin-Token": hash.slice(1) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const send = (input) => request("/api/run", { projectId: "fixture", runtime: "codex", permissionPreset: "workspace-write", ...input });
  const run = async (input) => {
    const response = await send(input);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(events.filter(({ type }) => type === "error").map(({ data }) => data), []);
    return events.find(({ type }) => type === "session")?.data;
  };
  const refuse = async (attachments) => {
    const response = await send({ prompt: "Look", attachments });
    assert.equal(response.status, 400);
    return (await response.json()).error;
  };
  /** The input of the newest turn: its images and the attached paths of its prompt. */
  const lastTurn = async () => {
    const input = JSON.parse((await readFile(log, "utf8")).trim().split("\n").at(-1));
    const text = input[0].text;
    return { text, images: input.filter(({ type }) => type === "image").map(({ url: image }) => image),
      paths: [...text.matchAll(/^- (".*") \(/gm)].map(([, value]) => JSON.parse(value)) };
  };
  return { home, workspace, outside, request, run, refuse, lastTurn };
}

test("an external runtime gets copies of a pasted image, an HTML file and a ZIP from outside the project", { timeout: 60_000 }, async (t) => {
  const { home, workspace, outside, request, run, lastTurn } = await setup(t);
  await writeFile(join(outside, "index.html"), "<h1>One</h1>");
  await writeFile(join(outside, "site.zip"), Buffer.from("PK\x03\x04 fixture"));
  await writeFile(join(workspace, "inside.txt"), "inside");
  const pasted = await request("/api/attachments/pasted-image", { dataUrl: `data:image/png;base64,${PNG.toString("base64")}` });
  assert.equal(pasted.status, 201);
  const { attachment } = await pasted.json();

  const session = await run({ prompt: "Look at these", attachments: [
    { path: join(outside, "index.html") }, { path: join(outside, "site.zip") }, { path: join(workspace, "inside.txt") }, attachment ] });
  const first = await lastTurn();
  assert.equal(first.paths.length, 4);
  assert.equal(first.paths[2], "inside.txt");
  for (const file of [0, 1, 3].map((index) => first.paths[index])) {
    assert.match(file, new RegExp(`^\\.penguin/attachments/${session}/[0-9a-f]{12}/[^/]+$`));
  }
  assert.match(first.text, /copies from outside the workspace/);
  assert.ok(!first.text.includes(outside));
  assert.equal(await readFile(join(workspace, first.paths[0]), "utf8"), "<h1>One</h1>");
  assert.equal(await readFile(join(workspace, first.paths[1]), "latin1"), "PK\x03\x04 fixture");
  assert.deepEqual(await readFile(join(workspace, first.paths[3])), PNG);
  assert.deepEqual(first.images, [`data:image/png;base64,${PNG.toString("base64")}`]);
  // Git never sees the copies, and the chat keeps the original paths.
  assert.equal(await git(workspace, "status", "--porcelain", "--untracked-files=all"), "?? inside.txt\n");
  const saved = await loadSession({ id: session, penguinHome: home });
  assert.deepEqual(saved.events.find(({ type }) => type === "user").attachments.map(({ path }) => path),
    [join(outside, "index.html"), join(outside, "site.zip"), join(workspace, "inside.txt"), attachment.path]);

  // The next turn keeps what the agent did to its copy, and does not send the earlier picture again.
  await writeFile(join(workspace, first.paths[0]), "<h1>Agent</h1>");
  await run({ prompt: "And now?", session, permissionPreset: "read-only" });
  const second = await lastTurn();
  assert.deepEqual(second.paths, first.paths);
  assert.deepEqual(second.images, []);
  assert.equal(await readFile(join(workspace, first.paths[0]), "utf8"), "<h1>Agent</h1>");
  assert.equal(await readFile(join(outside, "index.html"), "utf8"), "<h1>One</h1>");

  // A changed original arrives as a new copy. A deleted one is left out and does not block the chat.
  await writeFile(join(outside, "index.html"), "<h1>Second version</h1>");
  await rm(join(outside, "site.zip"));
  await run({ prompt: "I changed it", session });
  const third = await lastTurn();
  assert.equal(third.paths.length, 3);
  assert.notEqual(third.paths[0], first.paths[0]);
  assert.equal(await readFile(join(workspace, third.paths[0]), "utf8"), "<h1>Second version</h1>");
  assert.equal(await readFile(join(workspace, first.paths[0]), "utf8"), "<h1>Agent</h1>");

  // The copies go with the chat, the originals stay.
  assert.equal((await request(`/api/sessions/${session}`, undefined, "DELETE")).status, 200);
  assert.equal(await missing(join(workspace, ".penguin/attachments", session)), true);
  assert.equal(await missing(join(outside, "index.html")), false);
});

test("an image from a stopped turn is sent again with the next message", { timeout: 60_000 }, async (t) => {
  const { outside, request, run, lastTurn } = await setup(t);
  await writeFile(join(outside, "screen.png"), PNG);
  const image = `data:image/png;base64,${PNG.toString("base64")}`;
  const response = await request("/api/run", { projectId: "fixture", runtime: "codex", prompt: "Wait", permissionPreset: "workspace-write",
    attachments: [{ path: join(outside, "screen.png") }] });
  let text = "";
  let session;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const events = text.split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line));
    if (session || !events.some(({ type }) => type === "session")) continue;
    session = events.find(({ type }) => type === "session").data;
    const { id } = events.find(({ type }) => type === "started").data;
    assert.equal((await request("/api/stop", { id })).status, 200);
  }
  await run({ prompt: "Now look", session });
  assert.deepEqual((await lastTurn()).images, [image]);
  await run({ prompt: "And again", session });
  assert.deepEqual((await lastTurn()).images, []);
});

test("protected files, links, folders and huge files from outside the project are refused by name", { timeout: 60_000 }, async (t) => {
  const { workspace, outside, refuse, run, lastTurn } = await setup(t);
  await writeFile(join(outside, ".env"), "TOKEN=fixture");
  await writeFile(join(outside, "notes.txt"), "notes");
  await link(join(outside, "notes.txt"), join(outside, "linked.txt"));
  await mkdir(join(outside, "photos"));
  await writeFile(join(outside, "movie.mp4"), "");
  await truncate(join(outside, "movie.mp4"), 1024 ** 3 + 1);
  assert.equal(await refuse([{ path: join(outside, ".env") }]), "“.env” is protected or a link and cannot be attached.");
  assert.equal(await refuse([{ path: join(outside, "linked.txt") }]), "“linked.txt” is protected or a link and cannot be attached.");
  assert.equal(await refuse([{ path: join(outside, "photos") }]),
    "“photos” is a folder outside this project, and Codex can only use folders inside it. Attach single files or a ZIP file instead.");
  assert.equal(await refuse([{ path: join(outside, "movie.mp4") }]),
    "“movie.mp4” is larger than 1 GB. Move it into the project folder to use it here.");
  assert.equal(await missing(join(workspace, ".penguin")), true);

  // Read Only chats get their copy too: Code Penguin makes it, not the agent.
  await rm(join(outside, "linked.txt"));
  await run({ prompt: "Look", permissionPreset: "read-only", attachments: [{ path: join(outside, "notes.txt") }] });
  assert.equal(await readFile(join(workspace, (await lastTurn()).paths[0]), "utf8"), "notes");

  // Folders inside the project work as before.
  await mkdir(join(workspace, "docs"));
  await run({ prompt: "Look", attachments: [{ path: join(workspace, "docs") }] });
  assert.deepEqual((await lastTurn()).paths, ["docs"]);
});

test("copies never follow a link, and a chat that did not start leaves none behind", { timeout: 60_000 }, async (t) => {
  const { workspace, outside, request, lastTurn } = await setup(t);
  const elsewhere = join(outside, "elsewhere");
  await Promise.all([mkdir(elsewhere), mkdir(join(workspace, ".penguin"))]);
  await writeFile(join(outside, "index.html"), "<h1>One</h1>");
  const failure = async (extra) => {
    const response = await request("/api/run", { projectId: "fixture", runtime: "codex", prompt: "Look", permissionPreset: "workspace-write",
      attachments: [{ path: join(outside, "index.html") }], ...extra });
    const events = (await response.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(!events.some(({ type }) => type === "session"));
    return events.find(({ type }) => type === "error").data;
  };
  // The runtime refuses before it opens a thread.
  assert.match(await failure({ runtimeSelection: { model: "missing", effort: "default" } }), /no longer advertises/);
  assert.deepEqual(await readdir(join(workspace, ".penguin/attachments")), [".gitignore"]);

  await rm(join(workspace, ".penguin/attachments"), { recursive: true });
  await symlink(elsewhere, join(workspace, ".penguin/attachments"));
  assert.match(await failure(), /^Could not copy “index\.html” into the project: Symlink component rejected/);
  assert.deepEqual(await readdir(elsewhere), []);
  await assert.rejects(lastTurn());
});
