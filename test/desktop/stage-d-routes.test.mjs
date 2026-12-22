import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

async function open(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-stage-d-")));
  const previous = { home: process.env.PENGUIN_HOME, shell: process.env.SHELL };
  process.env.PENGUIN_HOME = join(root, "home");
  process.env.SHELL = "/bin/sh";
  const project = join(root, "project");
  await mkdir(process.env.PENGUIN_HOME);
  await mkdir(project);
  const { url, server } = await startDesktop({ cwd: project });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    for (const [key, value] of [["PENGUIN_HOME", previous.home], ["SHELL", previous.shell]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null), headers: response.headers };
  };
  return { root, project, origin, headers, call };
}

test("index.html carries the style nonce that the CSP allows, and nothing inline", async (t) => {
  const { origin } = await open(t);
  const page = await fetch(origin + "/");
  const csp = page.headers.get("content-security-policy");
  const html = await page.text();
  const nonce = /<meta name="penguin-style-nonce" content="([^"]+)">/.exec(html)?.[1];
  assert.ok(nonce && nonce.length >= 20);
  assert.match(csp, new RegExp(`style-src 'self' 'nonce-${nonce.replace(/[+/=]/g, (c) => `\\${c}`)}'`));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp, /script-src 'self';/);
});

test("the editor saves only the version it opened, inside the workspace", async (t) => {
  const { project, root, call } = await open(t);
  await writeFile(join(project, "a.txt"), "one\n");
  await chmod(join(project, "a.txt"), 0o640);
  const opened = (await call("/api/workspace/file?path=a.txt")).body;
  assert.match(opened.hash, /^[0-9a-f]{64}$/);
  const saved = await call("/api/workspace/file", "PUT", { path: "a.txt", content: "two\n", baseHash: opened.hash });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "two\n");
  assert.equal((await stat(join(project, "a.txt"))).mode & 0o777, 0o640, "the mode is kept");
  const stale = await call("/api/workspace/file", "PUT", { path: "a.txt", content: "three\n", baseHash: opened.hash });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "file_changed");
  assert.equal(stale.body.details.hash, saved.body.hash);
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "two\n");

  // JSON escaping makes the body larger than the file; the limit applies to the content.
  const escaped = "\u001b".repeat(1024 * 1024);
  const large = await call("/api/workspace/file", "PUT", { path: "a.txt", content: escaped, baseHash: saved.body.hash });
  assert.equal(large.status, 200, JSON.stringify(large.body));
  assert.equal((await call("/api/workspace/file", "PUT", { path: "a.txt", content: escaped + "x", baseHash: large.body.hash })).body.code, "file_too_large");

  const zero = "0".repeat(64);
  assert.equal((await call("/api/workspace/file", "PUT", { path: "new.txt", content: "x", baseHash: zero })).body.code, "not_found");
  assert.equal((await call("/api/workspace/file", "PUT", { path: "../x", content: "x", baseHash: zero })).status >= 400, true);
  await writeFile(join(project, ".env"), "SECRET=1\n");
  assert.equal((await call("/api/workspace/file", "PUT", { path: ".env", content: "x", baseHash: zero })).status, 403);
  await writeFile(join(root, "outside.txt"), "keep\n");
  await symlink(join(root, "outside.txt"), join(project, "link.txt"));
  assert.ok((await call("/api/workspace/file", "PUT", { path: "link.txt", content: "x", baseHash: zero })).status >= 400);
  assert.equal(await readFile(join(root, "outside.txt"), "utf8"), "keep\n");
  assert.equal((await call("/api/workspace/file", "PUT", { path: "a.txt", content: "a\u0000b", baseHash: saved.body.hash })).body.code, "binary_file");
});

test("a terminal streams its shell over the token-protected routes", { timeout: 30_000 }, async (t) => {
  const { project, origin, headers, call } = await open(t);
  assert.equal((await fetch(origin + "/api/terminals", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status, 401);
  const created = await call("/api/terminals", "POST", { cols: 80, rows: 24 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, cwd } = created.body.terminal;
  assert.equal(cwd, project);
  assert.equal((await call(`/api/terminals?projectId=${created.body.terminal.projectId}`)).body.terminals.length, 1);

  const stream = await fetch(`${origin}/api/terminals/${id}/stream`, { headers });
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const read = async (pattern) => {
    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  };
  await read(/"type":"replay"/);
  assert.equal((await call(`/api/terminals/${id}/input`, "POST", { data: "echo hi-$((20+3))\n" })).status, 200);
  await read(/hi-23/);
  assert.equal((await call(`/api/terminals/${id}/resize`, "POST", { cols: 120, rows: 40 })).status, 200);
  assert.equal((await call(`/api/terminals/${id}/resize`, "POST", { cols: 9999, rows: 40 })).status, 400);
  assert.equal((await call(`/api/terminals/${id}`, "DELETE")).status, 200);
  await read(/"type":"closed"/);
  assert.equal((await reader.read()).done, true, "closing a terminal ends its stream");
  assert.equal((await call(`/api/terminals/${id}/input`, "POST", { data: "x" })).status, 404);
  assert.equal((await call(`/api/terminals/${id}/stream`)).status, 404);
});
