import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

async function fakeProvider(t) {
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-hardening-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(home);
  await mkdir(workspace);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const baseUrl = await fakeProvider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1,
    model: { provider: "openai-compatible", name: "fixture", baseUrl },
    sandbox: { denyPaths: [".env"] },
  }));
  const { url, server } = await startDesktop({ cwd: workspace, ...options });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const expect = async (path, method, body, status) => {
    const response = await call(path, method, body);
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };
  return { root, home, workspace, call, expect };
}

test("POST /api/mentions rejects invalid, outside and denied paths without leaking absolute paths", async (t) => {
  const { root, workspace, expect } = await fixture(t);
  const outsideFile = join(root, "outside.txt");
  await writeFile(outsideFile, "secret outside");
  await writeFile(join(workspace, ".env"), "SECRET=1");

  const outside = await expect("/api/mentions", "POST", { kind: "file", path: "../outside.txt" }, 403);
  assert.equal(outside.code, "outside_workspace");
  assert.ok(!outside.error.includes(workspace), outside.error);
  assert.ok(!outside.error.includes(outsideFile), outside.error);

  const denied = await expect("/api/mentions", "POST", { kind: "file", path: ".env" }, 403);
  assert.equal(denied.code, "denied");
  assert.ok(!denied.error.includes(workspace), denied.error);

  const invalid = await expect("/api/mentions", "POST", { kind: "file", path: "" }, 400);
  assert.equal(invalid.code, "invalid_path");
  assert.ok(!invalid.error.includes(workspace), invalid.error);
});

test("POST /api/mentions references folders under the same path rules", async (t) => {
  const { workspace, expect } = await fixture(t);
  await mkdir(join(workspace, "src"));
  await writeFile(join(workspace, "src", "a.txt"), "a");
  const { file } = await expect("/api/mentions", "POST", { kind: "folder", path: "src" }, 200);
  assert.deepEqual([file.kind, file.name], ["folder", "src"]);
  await expect("/api/mentions", "POST", { kind: "folder", path: "src/a.txt" }, 400);
  await expect("/api/mentions", "POST", { kind: "file", path: "src" }, 400);
  assert.equal((await expect("/api/mentions", "POST", { kind: "folder", path: ".." }, 403)).code, "outside_workspace");
});

test("PUT /api/sources/project does not leave the window busy when requireProject throws 404", async (t) => {
  const { expect } = await fixture(t, {
    preferences: {
      get: () => ({ projects: [], defaults: {} }),
      save: async () => undefined,
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
    },
  });
  await expect("/api/sources/project", "PUT", { sources: [] }, 404);
  const saved = await expect("/api/preferences", "PUT", { kind: "appearance", theme: "dark" }, 200);
  assert.equal(saved.saved, true);
});

test("exclusive-write 409 responses carry code busy and unsupported plugin methods return 404", async (t) => {
  let entered;
  const saveStarted = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const prefs = {
    providers: [{ id: "profile-test", label: "Test", baseUrl: "https://example.test/v1", models: ["m1"], hasKey: false }],
    defaults: {},
  };
  const { expect } = await fixture(t, {
    preferences: {
      get: () => structuredClone(prefs),
      async save() {
        entered();
        await gate;
      },
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
    },
  });

  await expect("/api/plugins/sample", "POST", {}, 404);

  const first = expect("/api/preferences", "PUT", { kind: "appearance", theme: "dark" }, 200);
  await saveStarted;
  try {
    const busyPrefs = await expect("/api/preferences", "PUT", { kind: "appearance", theme: "light" }, 409);
    assert.equal(busyPrefs.code, "busy");
    const busyRefresh = await expect("/api/providers/profile-test/models/refresh", "POST", undefined, 409);
    assert.equal(busyRefresh.code, "busy");
  } finally {
    release();
  }
  await first;
});

test("POST /api/run releases the run slot and session lock when settings.browser throws synchronously", async (t) => {
  let throwBrowser = true;
  const { call, expect } = await fixture(t, {
    browser: () => {
      if (throwBrowser) throw new Error("browser boom");
      return undefined;
    },
  });
  const session = await expect("/api/sessions", "POST", { title: "Retry after browser throw" }, 201);

  const failed = await call("/api/run", "POST", { prompt: "first try", session: session.id });
  assert.equal(failed.status, 500);
  assert.match((await failed.json()).error, /browser boom/);

  throwBrowser = false;
  const retry = await call("/api/run", "POST", { prompt: "second try", session: session.id });
  assert.equal(retry.status, 200);
  const events = (await retry.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
});
