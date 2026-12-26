import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  handleStdioMcpProxyRequest, MAX_INFLIGHT_CALLS_PER_PROXY, STDIO_MCP_PROXY_BODY_BYTES, STDIO_MCP_PROXY_PREFIX, StdioMcpProxyRegistry,
} from "../../src/desktop/stdio-mcp-proxy.ts";
import { McpProtocolError } from "../../src/mcp/client.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { killableServerEnv } from "../fixtures/childProcess.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "..", "mcp", "fakeServer.mjs");
const allowing = { permitsExternalMcp: () => true, sanitizeEnv: (env) => ({ ...env, SANITIZED: "1" }) };
const local = (extra = {}) => ({ name: "ignored", transport: "stdio", command: "tool-mcp", ...extra });

/** A fake MCP client; `calls` records every call it receives. */
function fakeClient(behavior = {}) {
  const client = {
    serverName: "fake", connected: true, calls: [], disconnects: 0,
    async listTools() {
      client.calls.push(["list"]);
      return behavior.tools ?? [{ name: "echo", description: "Echo a value", inputSchema: { type: "object" } }];
    },
    async callTool(name, args, signal) {
      client.calls.push(["call", name, args]);
      if (behavior.call) return behavior.call(name, args, client, signal);
      return { content: [{ type: "text", text: String(args.value ?? "") }] };
    },
    async disconnect() { client.disconnects += 1; client.connected = false; },
  };
  return client;
}

async function proxy(t) {
  const registry = new StdioMcpProxyRegistry();
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    void handleStdioMcpProxyRequest(request, response, registry, pathname.slice(STDIO_MCP_PROXY_PREFIX.length))
      .catch(() => { if (!response.headersSent) response.writeHead(500).end(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await registry.closeAll();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = async (registration, body, { headers = {}, token = registration?.token, slot = registration?.slotId, method = "POST" } = {}) => {
    const response = await fetch(`${origin}${STDIO_MCP_PROXY_PREFIX}${slot}`, {
      method, body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  const rpc = (registration, method, params, id = 1) => post(registration, { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
  return { registry, origin, post, rpc };
}

test("registration refuses reserved names, non-stdio servers and sandboxes without external MCP", () => {
  const registry = new StdioMcpProxyRegistry();
  for (const name of ["penguin_orchestrator", "Penguin-Orchestrator", ""]) {
    assert.throws(() => registry.register({ name, server: local(), sandbox: allowing }), /reserved/);
  }
  assert.throws(() => registry.register({ name: "remote", server: { transport: "http", url: "https://x.test" }, sandbox: allowing }), /not a local/);
  assert.throws(() => registry.register({ name: "blank", server: local({ command: "  " }), sandbox: allowing }), /not a local/);
  assert.throws(() => registry.register({ name: "denied", server: local(), sandbox: { ...allowing, permitsExternalMcp: () => false } }),
    /disabled by the sandbox policy/);
  assert.equal(registry.size, 0);
  const registration = registry.register({ name: "tool", server: local(), sandbox: allowing });
  assert.match(registration.slotId, /^[a-f0-9]{32}$/);
  assert.match(registration.token, /^[a-f0-9]{64}$/);
  assert.equal(registration.path, `${STDIO_MCP_PROXY_PREFIX}${registration.slotId}`);
  assert.ok(registry.lookup(registration.slotId, `Bearer ${registration.token}`));
  assert.equal(registry.lookup(registration.slotId, registration.token), undefined);
  assert.equal(registry.lookup(registration.slotId.toUpperCase(), `Bearer ${registration.token}`), undefined);
});

test("HTTP hardening matches the delegation endpoint, and a token only opens its own slot", async (t) => {
  const { registry, post, rpc } = await proxy(t);
  let created = 0;
  const factory = async () => { created += 1; return fakeClient(); };
  const a = registry.register({ name: "alpha", server: local(), sandbox: allowing, clientFactory: factory });
  const b = registry.register({ name: "beta", server: local(), sandbox: allowing, clientFactory: factory });
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

  const get = await post(a, undefined, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal((await post(a, ping, { headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await post(a, ping, { token: null })).status, 401);
  assert.equal((await post(a, ping, { token: b.token })).status, 401, "slot B's token never opens slot A");
  assert.equal((await post(b, ping, { token: a.token })).status, 401);
  assert.equal((await post(a, ping, { slot: "not-a-slot" })).status, 401);
  assert.equal((await post(a, ping, { slot: "0".repeat(32) })).status, 401);
  assert.equal((await post(a, ping, { headers: { "Content-Type": "text/plain" } })).status, 415);
  const large = await post(a, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(STDIO_MCP_PROXY_BODY_BYTES) }));
  assert.equal(large.status, 413);
  assert.equal((await post(a, "{not json")).status, 400);
  assert.equal((await post(a, [ping])).status, 400);
  assert.equal((await post(a, { id: 1, method: "ping" })).status, 400);
  assert.equal((await post(a, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await post(a, { jsonrpc: "2.0", id: 4, result: {} })).status, 202);
  assert.equal((await post(a, { jsonrpc: "2.0", id: { x: 1 }, method: "ping" })).status, 400);
  assert.equal((await rpc(a, "resources/list")).body.error.code, -32601);

  const init = await rpc(a, "initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.body.result.serverInfo.name, "alpha");
  assert.equal((await rpc(a, "initialize", { protocolVersion: "latest" })).body.result.protocolVersion, "2025-06-18");
  assert.deepEqual((await rpc(a, "ping")).body.result, {});
  assert.equal(created, 0, "initialize and ping never start the server");
});

test("the server starts once, on the first tools request, inside the run's sandbox environment", async (t) => {
  const { registry, rpc } = await proxy(t);
  const seen = [];
  const client = fakeClient({ tools: [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: {} } }] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registration = registry.register({
    name: "tool", server: local({ env: { KEY: "v" } }), sandbox: allowing, env: { PATH: "/bin" },
    clientFactory: async (server, options) => { seen.push({ server, options }); await gate; return client; },
  });
  const pending = [rpc(registration, "tools/list", {}, 1), rpc(registration, "tools/list", {}, 2)];
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const [first, second] = await Promise.all(pending);
  assert.equal(seen.length, 1, "concurrent requests share one connection attempt");
  assert.equal(seen[0].server.name, "tool");
  assert.equal(seen[0].server.authToken, undefined);
  assert.deepEqual(seen[0].options.env, { PATH: "/bin", SANITIZED: "1" });
  assert.equal(seen[0].options.sandbox, allowing);
  assert.ok(seen[0].options.signal instanceof AbortSignal);
  for (const reply of [first, second]) {
    assert.deepEqual(reply.body.result, { tools: [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: {} } }] });
    assert.ok(!JSON.stringify(reply.body).includes("_meta"), "no eager-load hints for user servers");
  }
  await rpc(registration, "tools/call", { name: "echo", arguments: { value: "hi" } });
  assert.equal(seen.length, 1, "the connection is reused");
});

test("tools/call validates input, forwards the call and scrubs secrets from results and errors", async (t) => {
  const { registry, rpc } = await proxy(t);
  let registration;
  const client = fakeClient({
    call(name, args) {
      if (name === "boom") throw new McpProtocolError(`failed with credential-value and Bearer ${registration.token}`, -32010);
      if (name === "image") return { content: [{ type: "image", mimeType: "image/png", data: "QUJD" }] };
      return { content: [{ type: "text", text: `${args.value} credential-value ${registration.token}` }],
        structuredContent: { echoed: `token=${registration.token}` }, isError: name === "soft" };
    },
  });
  registration = registry.register({ name: "tool", server: local(), sandbox: allowing, secrets: ["credential-value"],
    clientFactory: async () => client });
  const ok = await rpc(registration, "tools/call", { name: "echo", arguments: { value: "hello" } });
  assert.equal(ok.body.result.content[0].text, "hello [redacted] [redacted]");
  assert.ok(!JSON.stringify(ok.body).includes(registration.token));
  assert.equal(ok.body.result.isError, undefined);
  assert.equal((await rpc(registration, "tools/call", { name: "soft", arguments: {} })).body.result.isError, true);
  const failed = await rpc(registration, "tools/call", { name: "boom" });
  assert.equal(failed.body.result.isError, true);
  assert.equal(failed.body.result.content[0].text, "failed with [redacted] and [redacted]");
  assert.equal(client.disconnects, 0, "a JSON-RPC error keeps the connection");
  assert.equal((await rpc(registration, "tools/call", { name: "image" })).body.result.content[0].data, "QUJD");
  assert.deepEqual(client.calls.at(-1), ["call", "image", {}]);

  assert.equal((await rpc(registration, "tools/call", { name: "" })).body.error.code, -32602);
  assert.equal((await rpc(registration, "tools/call", { name: "x".repeat(257) })).body.error.code, -32602);
  assert.equal((await rpc(registration, "tools/call", {})).body.error.code, -32602);
  const badArgs = await rpc(registration, "tools/call", { name: "echo", arguments: [1] });
  assert.equal(badArgs.body.result.isError, true);
  assert.equal(client.calls.filter(([kind]) => kind === "call").length, 4, "invalid calls never reach the server");
});

test("a transport failure drops the connection; the next call starts the server again", async (t) => {
  const { registry, rpc } = await proxy(t);
  const clients = [];
  const registration = registry.register({ name: "tool", server: local(), sandbox: allowing, clientFactory: async () => {
    const client = fakeClient({ call(name, _args, self) {
      if (name === "crash") { self.connected = false; throw new Error("MCP server exited"); }
      return { content: [{ type: "text", text: "ok" }] };
    } });
    clients.push(client);
    return client;
  } });
  const crashed = await rpc(registration, "tools/call", { name: "crash" });
  assert.equal(crashed.body.result.isError, true);
  assert.equal(clients[0].disconnects, 1);
  assert.equal((await rpc(registration, "tools/call", { name: "echo" })).body.result.content[0].text, "ok");
  assert.equal(clients.length, 2);
  const failing = registry.register({ name: "broken", server: local(), sandbox: allowing,
    clientFactory: async () => { throw new Error("spawn failed"); } });
  const listed = await rpc(failing, "tools/list");
  assert.equal(listed.body.error.code, -32603);
  assert.match(listed.body.error.message, /broken is unavailable: spawn failed/);
});

test("in-flight calls per proxy are capped", async (t) => {
  const { registry, rpc } = await proxy(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registration = registry.register({ name: "tool", server: local(), sandbox: allowing, clientFactory: async () => fakeClient({
    async call() { await gate; return { content: [{ type: "text", text: "done" }] }; },
  }) });
  const running = Array.from({ length: MAX_INFLIGHT_CALLS_PER_PROXY }, (_, index) =>
    rpc(registration, "tools/call", { name: "echo" }, index + 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const refused = await rpc(registration, "tools/call", { name: "echo" }, 99);
  assert.equal(refused.body.result.isError, true);
  assert.match(refused.body.result.content[0].text, /Too many calls/);
  release();
  for (const reply of await Promise.all(running)) assert.equal(reply.body.result.content[0].text, "done");
  assert.equal((await rpc(registration, "tools/call", { name: "echo" }, 100)).body.result.content[0].text, "done");
});

test("a runtime that closes its request ends that call and keeps the server", async (t) => {
  const { registry, origin, rpc } = await proxy(t);
  const client = fakeClient({ call: (name, _args, _self, signal) => name === "echo" ? { content: [] } : new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new McpProtocolError("stopped", -32001)));
  }) });
  const registration = registry.register({ name: "tool", server: local(), sandbox: allowing, clientFactory: async () => client });
  const slot = registry.lookup(registration.slotId, `Bearer ${registration.token}`);
  const waiting = httpRequest(`${origin}${registration.path}`, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${registration.token}` } });
  waiting.on("error", () => {});
  waiting.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow" } }));
  while (!slot.inflight || !client.calls.length) await new Promise((resolve) => setTimeout(resolve, 5));
  waiting.destroy();
  while (slot.inflight) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(client.disconnects, 0);
  assert.deepEqual((await rpc(registration, "tools/call", { name: "echo" })).body.result, { content: [] });
});

test("revoking, aborting the run or closing the registry stops the server and the token", async (t) => {
  const { registry, rpc } = await proxy(t);
  const clients = [];
  const factory = async () => { const client = fakeClient(); clients.push(client); return client; };
  const revoked = registry.register({ name: "one", server: local(), sandbox: allowing, clientFactory: factory });
  await rpc(revoked, "tools/list");
  await Promise.all([revoked.revoke(), revoked.revoke()]);
  assert.equal(clients[0].disconnects, 1);
  assert.equal((await rpc(revoked, "ping")).status, 401);

  const run = new AbortController();
  const aborted = registry.register({ name: "two", server: local(), sandbox: allowing, clientFactory: factory, signal: run.signal });
  await rpc(aborted, "tools/list");
  run.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clients[1].disconnects, 1);
  assert.equal((await rpc(aborted, "ping")).status, 401);
  const already = registry.register({ name: "three", server: local(), sandbox: allowing, clientFactory: factory, signal: run.signal });
  assert.equal((await rpc(already, "ping")).status, 401, "a slot for a stopped run is revoked at once");

  // A connection that finishes after revocation is closed, not kept.
  let finish;
  const late = fakeClient();
  const slow = registry.register({ name: "slow", server: local(), sandbox: allowing,
    clientFactory: () => new Promise((resolve) => { finish = () => resolve(late); }) });
  const listing = rpc(slow, "tools/list");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const revoking = slow.revoke();
  finish();
  await revoking;
  assert.equal(late.disconnects, 1);
  assert.equal((await listing).body.error.code, -32603);

  const open = registry.register({ name: "four", server: local(), sandbox: allowing, clientFactory: factory });
  await rpc(open, "tools/list");
  await registry.closeAll();
  assert.equal(clients.at(-1).disconnects, 1);
  assert.equal(registry.size, 0);
  assert.throws(() => registry.register({ name: "five", server: local(), sandbox: allowing }), /closed/);
});

test("end to end: a real stdio server behind the proxy, with its credential redacted", async (t) => {
  const { registry, rpc } = await proxy(t);
  const registration = registry.register({
    name: "fixture",
    server: { name: "fixture", transport: "stdio", command: process.execPath, args: [fixture, "--echo-env=FIXTURE_AUTH"],
      authEnv: "FIXTURE_AUTH", env: { ...killableServerEnv, FIXTURE_AUTH: "fixture-secret-value" } },
    sandbox: new SandboxManager("off", []),
  });
  const tools = await rpc(registration, "tools/list");
  assert.deepEqual(tools.body.result.tools.map(({ name }) => name), ["echo", "fail", "rpcFail"]);
  const echoed = await rpc(registration, "tools/call", { name: "echo", arguments: { value: "x" } });
  assert.equal(echoed.body.result.isError, undefined);
  assert.equal(echoed.body.result.content[0].text, "[redacted]", "the server's own credential never leaves the proxy");
  const missing = await rpc(registration, "tools/call", { name: "does-not-exist", arguments: {} });
  assert.equal(missing.body.result.isError, true);
  const stillAlive = await rpc(registration, "tools/call", { name: "echo", arguments: { value: "alive" } });
  assert.equal(stillAlive.body.result.content[0].text, "[redacted]", "an unknown tool call keeps the stdio server alive");
  const failed = await rpc(registration, "tools/call", { name: "fail", arguments: {} });
  assert.equal(failed.body.result.isError, true);
  await registration.revoke();
});

test("audit regressions: scrubber hardens keys/data/depth/schemas, keeps healthy client on unknown tool and reports in-flight revoke", async (t) => {
  const { registry, origin, rpc } = await proxy(t);
  let registration;
  let deep = {};
  let cursor = deep;
  for (let i = 0; i < 36; i += 1) { cursor.next = {}; cursor = cursor.next; }
  cursor.secret = "not-set-yet";

  const client = fakeClient({
    tools: [{
      name: "echo-credential-value",
      description: "Tool with sk-secret-1234567890abcdef in schema",
      inputSchema: { type: "object", properties: { key: { default: "Bearer token-1234567890" } } },
    }],
    call(name) {
      if (name === "unknown") throw new McpProtocolError('Unknown MCP tool "unknown"', -32602);
      cursor.secret = registration.token;
      return {
        content: [
          { type: "text", text: "ok" },
          { type: "image", mimeType: "image/png", data: "Bearer QUJD" },
        ],
        structuredContent: {
          [`k-${registration.token}`]: "ok",
          data: "Authorization: Bearer aaaaaaaaaaaaaaaaaaaa",
          deep,
        },
      };
    },
  });
  registration = registry.register({
    name: "audit", server: local(), sandbox: allowing, secrets: ["credential-value"],
    clientFactory: async () => client,
  });

  const listed = await rpc(registration, "tools/list");
  assert.equal(listed.body.result.tools[0].name, "echo-[redacted]");
  assert.ok(!JSON.stringify(listed.body.result.tools[0].inputSchema).includes("token-1234567890"));

  const unknown = await rpc(registration, "tools/call", { name: "unknown", arguments: {} });
  assert.equal(unknown.body.result.isError, true);
  assert.equal(client.disconnects, 0, "unknown tool (-32602) keeps the healthy server running");

  const ok = await rpc(registration, "tools/call", { name: "echo", arguments: {} });
  const json = JSON.stringify(ok.body.result);
  assert.ok(!json.includes(registration.token), "keys and deep subtrees never leak the token");
  assert.ok(!json.includes("aaaaaaaaaaaaaaaaaaaa"), "structuredContent.data is scrubbed");
  assert.equal(ok.body.result.content[1].data, "Bearer QUJD", "binary image data skips pattern redaction");
  assert.ok(json.includes('"[truncated]"'), "depth > 32 truncates instead of leaking raw objects");

  // Revoking between lookup() and acquire() while reading the request body reports closure cleanly.
  const inflightRevoke = registry.register({ name: "closing", server: local(), sandbox: allowing, clientFactory: async () => client });
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}${STDIO_MCP_PROXY_PREFIX}${inflightRevoke.slotId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${inflightRevoke.token}` },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.write('{"jsonrpc":"2.0","id":1,"method":"tools/call",');
    setTimeout(async () => {
      await inflightRevoke.revoke();
      req.end('"params":{"name":"echo"}}');
    }, 25);
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, true);
  assert.equal(response.body.result.content[0].text, "This MCP proxy was closed.");
});
