// Time limits of MCP requests, progress, cancellation and requests sent by the server (src/mcp/client.ts, limits.ts).
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpClient, McpManager } from "../../src/mcp/client.ts";
import { DEFAULT_MCP_CALL_LIMIT_MS, isMcpCallLimit, MAX_MCP_CALL_LIMIT_MS, startDeadline } from "../../src/mcp/limits.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { killableEnv } from "../fixtures/childProcess.mjs";
import { slowServer } from "./slowServer.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const options = (extra = {}) => ({ env: killableEnv(), sandbox: new SandboxManager("off", []), ...extra });
const read = (result) => JSON.parse(result.content[0].text);

/** Streamable HTTP: a request gets an event stream that ends with its response, anything else gets 202. */
async function httpServer(t, handle) {
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined || message.method === undefined) response.writeHead(202).end();
    else response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    handle(message, (reply) => {
      response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", ...reply })}\n\n`);
      if (reply.id === message.id && !reply.method) response.end();
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { name: "http", transport: "http", url: `http://127.0.0.1:${server.address().port}/mcp` };
}
const transports = {
  stdio: async () => ({ name: "stdio", transport: "stdio", command: process.execPath,
    args: [fileURLToPath(new URL("./slowServer.mjs", import.meta.url))] }),
  http: (t) => httpServer(t, slowServer()),
};

for (const [transport, define] of Object.entries(transports)) {
  test(`${transport}: a call that runs out of time is cancelled alone; progress keeps another one alive`, async (t) => {
    const client = await createMcpClient({ ...await define(t), timeoutMs: 1000 }, options());
    t.after(() => client.disconnect());
    const long = client.callTool("work", { ms: 1800, every: 200 });
    assert.equal(client.busy, true);
    await assert.rejects(client.callTool("work", { ms: 1600 }), (error) => {
      assert.match(error.message, /timed out after 1000ms .*longer timeoutMs/);
      assert.equal(error.code, -32001);
      return true;
    });
    assert.equal(client.connected, true);
    assert.equal(read(await long), "done");
    assert.equal(client.busy, false);
    const { connects, cancelled } = read(await client.callTool("seen", {}));
    // Requests 1 and 2 are the handshake and the listing.
    assert.deepEqual({ connects, cancelled }, { connects: 1, cancelled: [4] });
  });

  test(`${transport}: a signal stops one call and keeps the connection`, async (t) => {
    const client = await createMcpClient(await define(t), options());
    t.after(() => client.disconnect());
    const stop = new AbortController();
    const call = client.callTool("work", { ms: 20_000 }, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await assert.rejects(call, { code: -32001 });
    await assert.rejects(client.callTool("work", { ms: 1 }, stop.signal), { code: -32001 });
    assert.deepEqual(read(await client.callTool("seen", {})).cancelled, [3]);
  });

  test(`${transport}: requests of the server get an answer, also with the ID of an open call`, async (t) => {
    const client = await createMcpClient(await define(t), options());
    t.after(() => client.disconnect());
    assert.deepEqual(read(await client.callTool("ask", { method: "ping" })), { id: 9000, result: {} });
    assert.deepEqual(read(await client.callTool("ask", { method: "ping", sameId: true })), { id: 4, result: {} });
    const { id, error } = read(await client.callTool("ask", { method: "sampling/createMessage" }));
    assert.deepEqual([id, error.code], [9000, -32601]);
  });
}

test("health check and discovery leave a server alone that is busy with a call", async (t) => {
  const handle = slowServer({ serial: true });
  const manager = new McpManager();
  t.after(() => manager.closeAll());
  // The short limit is far below the length of the call.
  await manager.connectAll({ slow: { ...await httpServer(t, handle), timeoutMs: 10_000 } }, options({ timeoutMs: 150 }));
  const client = manager.get("slow");
  const call = manager.callTool("mcp__slow__work", { ms: 900, listChanged: true });
  await wait(100);
  await manager.checkHealth();
  assert.deepEqual(await manager.tools(), [], "the changed listing is not available yet");
  assert.equal(read(await call), "done");
  assert.equal(manager.get("slow"), client);
  assert.equal(handle.state.connects, 1);
  assert.equal(handle.state.pings, 0);
  await manager.checkHealth();
  assert.equal(handle.state.pings, 1);
  assert.equal((await manager.tools()).length, 4);
});

test("a server that hangs is kept after one call and replaced when it does not answer before the next", async (t) => {
  const handle = slowServer();
  const manager = new McpManager();
  t.after(() => manager.closeAll());
  await manager.connectAll({ slow: { ...await httpServer(t, handle), timeoutMs: 1000 } }, options({ timeoutMs: 150 }));
  await assert.rejects(manager.callTool("mcp__slow__hang", {}), /timed out after 1000ms/);
  assert.equal(manager.get("slow").connected, true);
  await assert.rejects(manager.callTool("mcp__slow__seen", {}), /timed out after 150ms/);
  assert.equal(manager.get("slow"), undefined);
  handle.state.hung = false;
  assert.equal(read(await manager.callTool("mcp__slow__seen", {})).connects, 2);
});

test("a call may take five minutes by default, any other request thirty seconds", async (t) => {
  t.mock.method(globalThis, "fetch", (_url, { body, signal }) => {
    const { id, method } = JSON.parse(body);
    if (method === "initialize") return Response.json({ id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
    if (method === "tools/list") return Response.json({ id, result: { tools: [{ name: "slow", inputSchema: { type: "object" } }] } });
    if (id === undefined) return new Response(null, { status: 202 });
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const definition = { name: "remote", transport: "http", url: "https://example.test/mcp" };
  const client = await createMcpClient(definition, options());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ended;
  const call = client.callTool("slow", {}).catch((error) => { ended = error; });
  t.mock.timers.tick(DEFAULT_MCP_CALL_LIMIT_MS - 1);
  await new Promise(setImmediate);
  assert.equal(ended, undefined);
  t.mock.timers.tick(1);
  await call;
  assert.match(ended.message, /timed out after 300000ms/);
  const ping = assert.rejects(client.ping(), /timed out after 30000ms/);
  t.mock.timers.tick(30_000);
  await ping;
  await client.disconnect();
});

test("progress restarts a limit but never moves its end", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expired = [];
  const deadline = startDeadline(100, 250, (ms) => expired.push(ms));
  t.mock.timers.tick(90);
  deadline.extend();
  t.mock.timers.tick(90);
  deadline.extend();
  t.mock.timers.tick(69);
  assert.deepEqual(expired, []);
  t.mock.timers.tick(1);
  t.mock.timers.tick(1000);
  assert.deepEqual(expired, [250]);
  startDeadline(100, 250, (ms) => expired.push(ms));
  startDeadline(100, 250, (ms) => expired.push(ms)).clear();
  t.mock.timers.tick(1000);
  assert.deepEqual(expired, [250, 100]);
});

test("a server's own limit is a whole number of milliseconds from one second to one hour", () => {
  for (const value of [1000, 90_000, MAX_MCP_CALL_LIMIT_MS]) assert.equal(isMcpCallLimit(value), true);
  for (const value of [999, MAX_MCP_CALL_LIMIT_MS + 1, 1500.5, Infinity, NaN, "90000", null, undefined]) assert.equal(isMcpCallLimit(value), false);
});
