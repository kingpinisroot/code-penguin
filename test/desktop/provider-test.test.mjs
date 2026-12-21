import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

async function modelServer(t, handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    await handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, server };
}

async function providerFixture(t, { providers = [], key = "fixture-provider-key-1234", preferences = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-provider-test-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  const saved = [];
  const store = preferences ? {
    get: () => ({
      providers,
      ...(providers.length ? { defaults: { provider: providers[0].id, model: providers[0].models[0] } } : {}),
    }),
    save: async (update) => { saved.push(update); },
    key: async (id) => providers.some((profile) => profile.id === id) ? key : undefined,
    keyStorage: () => true,
    mcpAuthToken: async () => undefined,
  } : undefined;
  const { url, server } = await startDesktop({ cwd: workspace, ...(store ? { preferences: store } : {}) });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  async function request(path, method = "POST", body, expected = 200) {
    const response = await fetch(origin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  }
  return { origin, headers, key, providers, saved, request };
}

test("provider test lists models, checks a requested model, redacts the key and persists nothing", { timeout: 30_000 }, async (t) => {
  const key = "sk-local-secret-key-1234";
  const endpoint = await modelServer(t, (request, response) => {
    if (request.method !== "GET" || request.url !== "/v1/models" ||
        request.headers.authorization !== `Bearer ${key}`) {
      response.writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: `Unauthorized ${key}` }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      data: [
        { id: "model-a" }, { id: "model-b" }, { id: "model-a" }, { id: `leak-${key}` },
      ],
    }));
  });
  const profile = { id: "profile-local", label: "Local", baseUrl: endpoint.url, models: ["model-a"], hasKey: true };
  const { request, saved } = await providerFixture(t, { providers: [profile], key });

  const plain = await request(`/api/providers/${profile.id}/test`);
  assert.equal(plain.ok, true);
  assert.equal(plain.id, profile.id);
  assert.deepEqual(plain.models, ["model-a", "model-b"]);
  assert.equal(typeof plain.durationMs, "number");
  assert.ok(plain.durationMs >= 0);
  assert.equal("model" in plain, false);
  assert.equal("modelAvailable" in plain, false);
  assert.ok(!JSON.stringify(plain).includes(key));

  const available = await request(`/api/providers/${profile.id}/test`, "POST", { model: "model-b" });
  assert.deepEqual([available.ok, available.id, available.model, available.modelAvailable], [true, profile.id, "model-b", true]);
  const missing = await request(`/api/providers/${profile.id}/test`, "POST", { model: "not-listed" });
  assert.deepEqual([missing.ok, missing.model, missing.modelAvailable], [true, "not-listed", false]);
  assert.ok(!JSON.stringify(available).includes(key));
  assert.ok(!JSON.stringify(missing).includes(key));

  assert.equal(saved.length, 0, "the connection test persists nothing");
  assert.equal(endpoint.requests.length, 3);
  for (const observed of endpoint.requests) {
    assert.equal(observed.method, "GET");
    assert.equal(observed.url, "/v1/models");
    assert.equal(observed.headers.authorization, `Bearer ${key}`);
  }
});

test("provider test maps HTTP 401/403 to unauthorized and other statuses to http_error without keys", { timeout: 30_000 }, async (t) => {
  const key = "sk-local-secret-key-5678";
  let responseStatus = 401;
  const endpoint = await modelServer(t, (_request, response) => {
    response.writeHead(responseStatus, { "content-type": "text/plain" }).end(`Provider echoed ${key}`);
  });
  const profile = { id: "profile-errors", label: "Errors", baseUrl: endpoint.url, models: ["model-a"], hasKey: true };
  const { request } = await providerFixture(t, { providers: [profile], key });

  for (const [status, code] of [[401, "unauthorized"], [403, "unauthorized"], [500, "http_error"], [503, "http_error"]]) {
    responseStatus = status;
    const result = await request(`/api/providers/${profile.id}/test`);
    assert.equal(result.ok, false, String(status));
    assert.equal(result.id, profile.id);
    assert.equal(result.code, code, String(status));
    assert.equal(result.httpStatus, status);
    assert.equal(typeof result.durationMs, "number");
    assert.equal(typeof result.error, "string");
    assert.ok(result.error.length > 0);
    assert.ok(!JSON.stringify(result).includes(key), `key leaked for ${status}`);
    assert.ok(!JSON.stringify(result).includes("sk-local"));
  }
});

test("provider test maps a hanging model endpoint to code timeout", { timeout: 30_000 }, async (t) => {
  const key = "sk-local-secret-key-9012";
  const originalSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    originalSetTimeout(callback, ms === 45_000 ? 150 : ms, ...args));
  const endpoint = await modelServer(t, () => { /* never answer */ });
  const profile = { id: "profile-hang", label: "Hang", baseUrl: endpoint.url, models: ["model-a"], hasKey: true };
  const { request } = await providerFixture(t, { providers: [profile], key });

  const result = await request(`/api/providers/${profile.id}/test`);
  assert.equal(result.ok, false);
  assert.equal(result.id, profile.id);
  assert.equal(result.code, "timeout");
  assert.equal("httpStatus" in result, false);
  assert.equal(typeof result.durationMs, "number");
  assert.equal(result.error, "The provider did not answer in time.");
  assert.ok(!JSON.stringify(result).includes(key));
  assert.equal(endpoint.requests.length, 1);
});

test("provider test aborts the model request when the client disconnects", { timeout: 30_000 }, async (t) => {
  let started;
  let closed;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const closedPromise = new Promise((resolve) => { closed = resolve; });
  const endpoint = await modelServer(t, (request) => {
    started();
    request.on("close", () => closed());
  });
  const profile = { id: "profile-abort", label: "Abort", baseUrl: endpoint.url, models: ["model-a"], hasKey: true };
  const { origin, headers, request } = await providerFixture(t, { providers: [profile] });
  // The server is reachable and the fixture responds to normal validation.
  await request("/api/providers/profile-missing/test", "POST", undefined, 404);

  const client = new AbortController();
  const pending = fetch(origin + `/api/providers/${profile.id}/test`, {
    method: "POST", headers, body: "{}", signal: client.signal,
  }).catch((error) => error);
  await startedPromise;
  client.abort();
  const error = await pending;
  assert.equal(error.name, "AbortError");
  await Promise.race([
    closedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("The provider request was not aborted.")), 3000)),
  ]);
});

test("provider test returns 404 for unknown providers, 400 for invalid models and 409 without desktop preferences", { timeout: 30_000 }, async (t) => {
  const endpoint = await modelServer(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "model-a" }] }));
  });
  const profile = { id: "profile-local", label: "Local", baseUrl: endpoint.url, models: ["model-a"], hasKey: true };
  const { request } = await providerFixture(t, { providers: [profile] });

  const unknown = await request("/api/providers/profile-missing/test", "POST", undefined, 404);
  assert.match(unknown.error, /not found/i);
  for (const model of ["", 42, null, "a".repeat(201), "bad\nmodel", "bad\u0000model"]) {
    const invalid = await request(`/api/providers/${profile.id}/test`, "POST", { model }, 400);
    assert.equal(invalid.code, "invalid_parameter", JSON.stringify(model));
    assert.equal(invalid.details?.parameter, "model", JSON.stringify(model));
  }
  assert.equal(endpoint.requests.length, 0, "invalid requests never reach the provider");

  const noPreferences = await providerFixture(t, { preferences: false });
  const conflict = await noPreferences.request("/api/providers/profile-local/test", "POST", undefined, 409);
  assert.match(conflict.error, /desktop/i);
});

const discover = "/api/providers/models/discover";

test("discovery lists unsaved models and names, scrubs errors and supports anonymous endpoints", async t => {
  const key = "fake-discovery-key";
  const endpoint = await modelServer(t, (req, res) => {
    if (req.url === "/error/models") return res.writeHead(401).end(`Rejected ${key}`);
    res.end(JSON.stringify({ data: [{ id: "alpha", display_name: "Alpha" }, { id: key }, { id: "beta", name: key }] }));
  });
  const { request, saved } = await providerFixture(t);
  const baseUrl = endpoint.url;
  const result = await request(discover, "POST", { baseUrl, key });
  assert.deepEqual(result.models, ["alpha", "beta"]);
  assert.deepEqual(result.names, { alpha: "Alpha" });
  assert.ok(!JSON.stringify(result).includes(key));
  assert.equal(endpoint.requests[0].headers.authorization, `Bearer ${key}`);
  const error = await request(discover, "POST", { baseUrl: baseUrl.replace("/v1", "/error"), key });
  assert.equal(error.code, "unauthorized");
  assert.ok(!JSON.stringify(error).includes(key));
  assert.equal((await request(discover, "POST", { baseUrl })).ok, true);
  assert.equal(endpoint.requests.at(-1).headers.authorization, undefined);
  for (const invalid of ["http://example.org", "file:///tmp", baseUrl + "?query", "bad"]) {
    await request(discover, "POST", { baseUrl: invalid }, 400);
  }
  assert.deepEqual(saved, []);
});

test("discovery confines saved credentials to the exact saved endpoint", async t => {
  const endpoint = await modelServer(t, (_, res) => res.end(JSON.stringify({ data: [{ id: "one" }] })));
  const profile = { id: "profile-local", label: "Local", baseUrl: endpoint.url, models: ["one"], hasKey: true };
  const { request, saved, key } = await providerFixture(t, { providers: [profile] });
  const { id, baseUrl } = profile;
  for (const changed of [baseUrl + "/", baseUrl + "/other", "https://example.org"]) {
    const error = await request(discover, "POST", { id, baseUrl: changed }, 400);
    assert.match(error.error, /Enter the API key/);
  }
  assert.equal(endpoint.requests.length, 0);
  assert.equal((await request(discover, "POST", { id, baseUrl })).ok, true);
  assert.equal(endpoint.requests[0].headers.authorization, `Bearer ${key}`);
  await request(discover, "POST", { id, baseUrl: baseUrl + "/other", key: "fake-new-key" });
  assert.equal(endpoint.requests[1].headers.authorization, "Bearer fake-new-key");
  assert.deepEqual(saved, []);
});
