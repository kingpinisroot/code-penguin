import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpClient, McpManager } from "../../src/mcp/client.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";

const server = { name: "remote", transport: "http", url: "https://example.test/mcp", authType: "bearer", authToken: "private-fixture" };
const options = { sandbox: new SandboxManager("off", []) };
const ok = (id, result) => Response.json({ jsonrpc: "2.0", id, result });

test("resource-only MCP tools expose opaque handles, enforce the listing and bound redacted text", async (t) => {
  const uri = "docs://private/path";
  const reads = [];
  let contents = [{ uri, text: "private-" }, { uri, text: "fixture token=abcdef123456 " + "🐧".repeat(20000) }];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { method, params, id } = JSON.parse(init.body);
    if (method === "initialize") return ok(id, { protocolVersion: "2025-06-18", capabilities: { resources: {} } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "resources/list") return ok(id, { resources: [
      { name: "reference", uri }, { name: "bad", uri: "file:///etc/passwd" }, { name: "credential", uri: "https://u:p@x.test" },
    ] });
    assert.equal(method, "resources/read");
    reads.push(params.uri);
    return ok(id, { contents });
  });
  const client = await createMcpClient(server, options);
  t.after(() => client.disconnect());
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "read_resource");
  assert.doesNotMatch(JSON.stringify(tools), /docs:|private|file:|u:p/);
  const [id] = tools[0].inputSchema.properties.id.enum;
  await assert.rejects(client.readResource("docs://other"), /not allowlisted/);
  await assert.rejects(client.readResource("file:///etc/passwd"), /not allowlisted/);
  await assert.rejects(client.callTool("read_resource", { id, uri }), /not allowlisted/);
  assert.equal(reads.length, 0);
  const result = await client.callTool("read_resource", { id });
  assert.deepEqual(reads, [uri]);
  const text = result.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 32768);
  assert.match(text, /resource truncated/);
  assert.doesNotMatch(text, /private|fixture|abcdef/);
  for (const invalid of [[{ uri: "docs://other", text: "wrong" }], [{ uri, blob: "binary" }], [], Array(17).fill({ uri, text: "x" })]) {
    contents = invalid;
    await assert.rejects(client.readResource(uri), /text blocks/);
  }
});

test("MCP refreshes changed tools, recovers from transport and health failures and never replays calls", async (t) => {
  let connects = 0, calls = 0, lists = 0;
  let changed = false;
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { method, id } = JSON.parse(init.body);
    if (method === "initialize") {
      connects++;
      return ok(id, { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } } });
    }
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") {
      lists++;
      return ok(id, { tools: [{ name: changed ? "new" : "old", inputSchema: { type: "object" } }] });
    }
    if (method === "tools/call" && ++calls === 1) {
      changed = true;
      return new Response('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n' +
        `data: {"jsonrpc":"2.0","id":${id},"result":{"content":[]}}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(null, { status: 503 });
  });
  const manager = new McpManager();
  t.after(() => manager.closeAll());
  await manager.connectAll({ remote: server }, { ...options, signal: abort.signal });
  await manager.callTool("mcp__remote__old", {});
  assert.equal((await manager.tools())[0].name, "mcp__remote__new");
  assert.equal(lists, 2);
  await assert.rejects(manager.callTool("mcp__remote__old", {}), /Unknown/);
  await assert.rejects(manager.callTool("mcp__remote__new", {}), /503/);
  assert.equal(manager.get("remote"), undefined);
  await Promise.all([manager.tools(), manager.tools()]);
  assert.equal(connects, 2);
  assert.equal(calls, 2);
  await manager.checkHealth();
  assert.equal(connects, 3);
  assert.equal(lists, 4);
  abort.abort();
  assert.deepEqual(await manager.tools(), []);
  await manager.checkHealth();
  assert.equal(connects, 3);
});

test("HTTP MCP refuses arbitrary cleartext credential headers before fetch", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  await assert.rejects(createMcpClient({ name: "unsafe", transport: "http", url: "http://example.test",
    headers: { "X-Private": "credential" } }, options), /HTTPS/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the supervisor recovers after every initial handshake fails and cannot reopen after shutdown", async (t) => {
  let attempts = 0;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { method, id } = JSON.parse(init.body);
    if (method === "initialize") {
      if (++attempts === 1) return new Response(null, { status: 503 });
      return ok(id, { protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    }
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    return ok(id, { tools: [{ name: "recovered", inputSchema: { type: "object" } }] });
  });
  const manager = new McpManager();
  t.after(() => manager.closeAll());
  const status = await manager.connectAll({ remote: server }, options);
  assert.deepEqual(status.connected, []);
  assert.equal(status.errors.length, 1);
  assert.deepEqual(await manager.tools(), []);
  assert.equal(attempts, 1);
  now += 5001;
  await manager.checkHealth();
  assert.equal((await manager.tools())[0].name, "mcp__remote__recovered");
  await manager.closeAll();
  await manager.checkHealth();
  assert.deepEqual(await manager.tools(), []);
  assert.equal(attempts, 2);
});
