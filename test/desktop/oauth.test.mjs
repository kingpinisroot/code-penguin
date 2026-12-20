import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

async function fixture(t) {
  const state = { origin: "", authorization: [], toolsCalls: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, state.origin);
    const json = (status, body, headers = {}) => {
      response.writeHead(status, { "Content-Type": "application/json", ...headers });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (url.pathname === "/mcp") {
      state.authorization.push(request.headers.authorization);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (request.headers.authorization !== "Bearer access-1") {
        response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${state.origin}/.well-known/oauth-protected-resource"` });
        response.end();
        return;
      }
      if (input.id === undefined) { response.writeHead(202); response.end(); return; }
      if (input.method === "initialize") {
        json(200, { jsonrpc: "2.0", id: input.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
      } else if (input.method === "tools/list") {
        state.toolsCalls++;
        json(200, { jsonrpc: "2.0", id: input.id, result: { tools: [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: {} } }] } });
      } else {
        json(200, { jsonrpc: "2.0", id: input.id, result: {} });
      }
      return;
    }
    if (url.pathname === "/public") {
      json(200, { jsonrpc: "2.0", id: 1, result: {} });
      return;
    }
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      json(200, { resource: `${state.origin}/mcp`, authorization_servers: [state.origin] });
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      json(200, { issuer: state.origin, authorization_endpoint: `${state.origin}/authorize`,
        token_endpoint: `${state.origin}/token`, registration_endpoint: `${state.origin}/register` });
      return;
    }
    if (url.pathname === "/register") {
      json(200, { client_id: "client-1" });
      return;
    }
    if (url.pathname === "/token") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      assert.equal(form.get("code"), "code-1");
      json(200, { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, token_type: "Bearer" });
      return;
    }
    json(404, { error: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return state;
}

test("desktop completes an MCP OAuth flow and uses the stored token", { timeout: 20_000 }, async (t) => {
  const peer = await fixture(t);
  const workspace = await mkdtemp(join(tmpdir(), "penguin-oauth-desktop-"));
  const home = join(workspace, "home");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(workspace, { recursive: true, force: true });
  });
  const stored = new Map();
  const opened = [];
  const { url, server } = await startDesktop({
    cwd: workspace,
    openExternal: async (target) => { opened.push(target); },
    preferences: {
      get: () => ({ mcp: {
        fixture: { transport: "http", url: `${peer.origin}/mcp`, oauth: { clientId: "pre-registered-client", scopes: ["repo", "read:user"] } },
        public: { transport: "http", url: `${peer.origin}/public` },
      } }),
      save: async () => {},
      key: async () => undefined,
      keyStorage: () => true,
      mcpAuthToken: async () => undefined,
      mcpOAuth: async (name) => stored.get(name),
      saveMcpOAuth: async (name, tokens) => {
        if (tokens === null) stored.delete(name);
        else stored.set(name, tokens);
      },
    },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });

  const boot = await (await send("/api/bootstrap")).json();
  assert.equal(boot.mcp.find(({ name }) => name === "fixture").oauth, true);
  assert.equal(boot.mcp.find(({ name }) => name === "fixture").oauthStatus, "disconnected");
  assert.equal(boot.mcp.find(({ name }) => name === "fixture").oauthClientId, "pre-registered-client");
  assert.deepEqual(boot.mcp.find(({ name }) => name === "fixture").oauthScopes, ["repo", "read:user"]);
  assert.equal(boot.mcp.find(({ name }) => name === "public").oauth, true,
    "unlisted HTTP MCP servers can try OAuth discovery too");
  assert.deepEqual(await (await send("/api/mcp/oauth/start", "POST", { name: "public" })).json(),
    { connected: false, supported: false, authorizationRequired: false });

  const started = await (await send("/api/mcp/oauth/start", "POST", { name: "fixture" })).json();
  assert.equal(started.opened, true);
  assert.equal(opened[0], started.authorizationUrl);
  assert.equal(new URL(started.authorizationUrl).searchParams.get("client_id"), "pre-registered-client");
  assert.equal(new URL(started.authorizationUrl).searchParams.get("scope"), "repo read:user");
  const state = new URL(started.authorizationUrl).searchParams.get("state");
  assert.ok(state);

  // The callback is unauthenticated (a browser redirect) but state-validated.
  const rejected = await fetch(`${origin}/oauth/callback?code=code-1&state=not-the-state`);
  assert.equal(rejected.status, 400);
  assert.equal(stored.size, 0);

  const callback = await fetch(`${origin}/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`);
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /connected to fixture/);
  assert.equal(stored.get("fixture").accessToken, "access-1");
  assert.equal(stored.get("fixture").refreshToken, "refresh-1");
  assert.equal((await (await send("/api/mcp/oauth/status?name=fixture")).json()).connected, true);

  for (const route of ["/api/bootstrap", "/api/mcp/oauth/status?name=fixture"]) {
    const body = await (await send(route)).text();
    assert.doesNotMatch(body, /access-1|refresh-1|accessToken|refreshToken|clientSecret/);
  }
  const tools = await send("/api/tools", "POST", { mcpServer: "fixture" });
  assert.equal(tools.status, 200);
  const events = (await tools.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(events.find(({ type }) => type === "tools").data.some(({ name }) => name === "mcp__fixture__echo"));
  assert.ok(peer.authorization.includes("Bearer access-1"));
  assert.equal(peer.toolsCalls, 1);

  stored.get("fixture").expiresAt = Date.now() - 1;
  const expired = (await (await send("/api/bootstrap")).json()).mcp.find(({ name }) => name === "fixture");
  assert.equal(expired.oauthStatus, "expired");
  stored.get("fixture").expiresAt = Date.now() + 3600000;
  stored.get("fixture").resource = peer.origin + "/another-server";
  assert.equal((await (await send("/api/mcp/oauth/status?name=fixture")).json()).connected, false);
  assert.equal((await (await send("/api/bootstrap")).json()).mcp.find(({ name }) => name === "fixture").oauthStatus, "disconnected");
  assert.equal((await send("/api/mcp/oauth?name=fixture", "DELETE")).status, 200);
  assert.equal(stored.size, 0);
});

test("GitHub signs in with a client ID through the device flow, without a secret", { timeout: 20_000 }, async (t) => {
  const resource = "https://api.githubcopilot.com/mcp/";
  const metadataUrl = "https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/";
  const forms = [];
  const replies = [];
  let refreshes = 0;
  const realFetch = globalThis.fetch;
  // Answers for GitHub only; nothing leaves this machine.
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (new URL(url).hostname === "127.0.0.1") return realFetch(input, options);
    const form = () => { const value = Object.fromEntries(new URLSearchParams(options.body)); forms.push(value); return value; };
    if (url === resource || url === "https://example.org/mcp/") return new Response(null, { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"` } });
    if (url === metadataUrl) return Response.json({ resource, authorization_servers: ["https://github.com/login/oauth"] });
    if (url === "https://github.com/.well-known/oauth-authorization-server/login/oauth") {
      return Response.json({ issuer: "https://github.com/login/oauth", authorization_endpoint: "https://github.com/login/oauth/authorize",
        token_endpoint: "https://github.com/login/oauth/access_token", device_authorization_endpoint: "https://github.com/login/device/code" });
    }
    if (url === "https://github.com/login/device/code") {
      form();
      return Response.json({ device_code: "device-secret", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 0.05 });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      if (form().grant_type === "refresh_token") {
        refreshes++;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return Response.json({ access_token: "gho-2", refresh_token: "ghr-2", expires_in: 28800, token_type: "bearer" });
      }
      return Response.json(replies.shift());
    }
    throw new Error(`Unexpected request to ${url}`);
  };
  const workspace = await mkdtemp(join(tmpdir(), "penguin-oauth-github-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(workspace, "home");
  t.after(async () => {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(workspace, { recursive: true, force: true });
  });
  const stored = new Map();
  const opened = [];
  const { url, server } = await startDesktop({
    cwd: workspace,
    openExternal: async (target) => { opened.push(target); },
    preferences: {
      get: () => ({ mcp: {
        github: { transport: "http", url: resource, oauth: { clientId: "Iv1.public", scopes: ["repo"] } },
        unregistered: { transport: "http", url: "https://example.org/mcp/" },
        hosted: { transport: "http", url: resource },
      } }),
      save: async () => {}, key: async () => undefined, keyStorage: () => true, mcpAuthToken: async () => undefined,
      mcpOAuth: async (name) => stored.get(name),
      saveMcpOAuth: async (name, tokens) => { if (tokens) stored.set(name, tokens); else stored.delete(name); },
    },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const send = (path, method = "GET", body) => realFetch(origin + path, {
    method, headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const start = (name) => send("/api/mcp/oauth/start", "POST", { name });
  const status = async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
    return send("/api/mcp/oauth/status?name=github");
  };

  const missing = await start("unregistered");
  assert.equal(missing.status, 409);
  const problem = await missing.text();
  assert.match(problem, /oauth_client_required/);
  assert.match(problem, /settings\/applications\/new/);
  assert.equal(opened.length, 0);

  const body = await (await start("github")).text();
  assert.doesNotMatch(body, /device-secret/);
  const page = JSON.parse(body).authorizationUrl;
  assert.deepEqual(opened, [page]);
  assert.equal(new URL(page).origin, origin);
  assert.deepEqual(forms[0], { client_id: "Iv1.public", resource, scope: "repo" });
  const html = await (await realFetch(page)).text();
  assert.match(html, /WDJB-MJHT/);
  assert.match(html, /href="https:\/\/github\.com\/login\/device"/);
  assert.doesNotMatch(html, /device-secret/);
  assert.equal((await realFetch(`${origin}/oauth/device?state=guess`)).status, 400);

  replies.push({ error: "authorization_pending" },
    { access_token: "gho-1", refresh_token: "ghr-1", expires_in: 28800, token_type: "bearer", scope: "repo" });
  assert.equal((await (await status()).json()).connected, false);
  assert.equal((await (await status()).json()).connected, true);
  assert.equal(stored.get("github").accessToken, "gho-1");
  assert.equal(stored.get("github").resource, resource);
  assert.equal((await realFetch(page)).status, 400, "the code page closes with the sign-in");

  // GitHub's refresh tokens are single-use: simultaneous requests must share one refresh.
  stored.get("github").expiresAt = Date.now() - 1;
  const both = await Promise.all([start("github"), start("github")]);
  for (const response of both) assert.deepEqual(await response.json(), { connected: true });
  assert.equal(refreshes, 1);
  assert.equal(stored.get("github").refreshToken, "ghr-2");
  assert.ok(forms.every((form) => !("client_secret" in form)));

  // A refusal ends the sign-in with its reason; disconnecting cancels a pending one.
  await send("/api/mcp/oauth?name=github", "DELETE");
  await start("github");
  replies.push({ error: "access_denied" });
  const declined = await status();
  assert.equal(declined.status, 409);
  assert.match(await declined.text(), /declined/);
  await start("github");
  await send("/api/mcp/oauth?name=github", "DELETE");
  const count = forms.length;
  assert.equal((await (await status()).json()).connected, false);
  assert.equal(forms.length, count, "a cancelled sign-in is not polled");

  assert.equal((await start("hosted")).status, 200);
  assert.equal(forms.at(-1).client_id, "Ov23liBMp3fpf3qnoLwU");
  assert.equal(forms.at(-1).scope, undefined);
  assert.equal(forms.at(-1).client_secret, undefined);
});
