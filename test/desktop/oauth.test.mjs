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
