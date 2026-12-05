// Integration tests for the production MCP client and manager
// (src/mcp/client.ts). Every test talks to a real stdio child process
// (process.execPath + test/mcp/fakeServer.mjs); no network is used.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import {
  createMcpClient,
  McpManager,
  McpProtocolError,
  qualifyMcpTool,
} from "../../src/mcp/client.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fakeServer.mjs");

function server(name = "fake", extraArgs = []) {
  return {
    name,
    transport: "stdio",
    command: process.execPath,
    args: [fixture, ...extraArgs],
  };
}

test("run-scoped stdio MCP shares Bubblewrap isolation and aborts in-flight calls", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "penguin-mcp-sandbox-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = path.join(root, "project");
  await mkdir(workspace);
  const privateFile = path.join(root, "private.txt");
  await writeFile(privateFile, "outside the workspace");
  const projectFixture = path.join(workspace, "fixture.mjs");
  await copyFile(fixture, projectFixture);
  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, true);
  const script = [
    "test \"$PWD\" = /workspace && test \"$HOME\" = /tmp/penguin-home",
    "test \"$FIXTURE_AUTH\" = fixture-secret",
    "test ! -e \"$1\"",
    'exec /usr/bin/node "$2" --hang-call',
  ].join(" && ");
  const definition = { name: "sandboxed", transport: "stdio", command: "/bin/bash",
    args: ["-c", script, "--", privateFile, projectFixture], authEnv: "FIXTURE_AUTH",
    env: { FIXTURE_AUTH: "fixture-secret" } };
  await assert.rejects(createMcpClient(definition, { sandbox: new SandboxManager("workspace-write", [], workspace) }), /disabled/);
  const controller = new AbortController();
  const client = await createMcpClient(definition, { sandbox, signal: controller.signal, timeoutMs: 5_000 });
  t.after(() => client.disconnect());
  assert.equal((await client.listTools())[0].name, "echo");
  const pending = client.callTool("echo", { value: "wait" });
  controller.abort();
  await assert.rejects(pending, /disconnected/);
  await client.disconnect();
  assert.equal(client.connected, false);
  await assert.rejects(createMcpClient(definition, { sandbox, signal: controller.signal }), { name: "AbortError" });
});

test("stdio MCP client initializes, lists tools and calls a tool", async () => {
  const client = await createMcpClient(server(), { timeoutMs: 5000 });
  try {
    assert.equal(client.connected, true);
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["echo", "fail", "rpcFail"]);
    assert.equal(tools[0].inputSchema.type, "object");
    assert.equal(tools[0].description, "Echo a value");
    const result = await client.callTool("echo", { value: "hello penguin" });
    assert.equal(result.content[0].text, "hello penguin");
    assert.equal(result.isError, false);
  } finally {
    await client.disconnect();
  }
  assert.equal(client.connected, false);
});

test("stdio client rejects unknown tools and protocol errors", async () => {
  const client = await createMcpClient(server("errors"), { timeoutMs: 5000 });
  try {
    await assert.rejects(client.callTool("missing", {}), /Unknown MCP tool "missing"/);
    await assert.rejects(client.callTool("rpcFail", {}), (error) => {
      assert.ok(error instanceof McpProtocolError);
      assert.equal(error.code, -32010);
      assert.match(error.message, /MCP error from "errors": call exploded/);
      return true;
    });
    const failed = await client.callTool("fail", {});
    assert.equal(failed.isError, true);
    assert.equal(failed.content[0].text, "tool failed");
  } finally {
    await client.disconnect();
  }

  await assert.rejects(
    createMcpClient({ ...server("bad"), args: [fixture, "--error-list"] }, { timeoutMs: 5000 }),
    /list failed/,
  );
  await assert.rejects(
    createMcpClient({ ...server("invalid"), args: [fixture, "--invalid-list"] }, { timeoutMs: 5000 }),
    /invalid tools\/list result/,
  );
  await assert.rejects(
    createMcpClient({ name: "nocmd", transport: "stdio" }),
    /requires a command/,
  );
});

test("McpManager namespaces tools and routes calls", async () => {
  const manager = new McpManager();
  const status = await manager.connectAll({ fake: server() }, { timeoutMs: 5000 });
  try {
    assert.deepEqual(status, { connected: ["fake"], errors: [] });
    const tools = await manager.tools();
    assert.equal(tools.length, 3);
    assert.equal(tools[0].name, qualifyMcpTool("fake", "echo"));
    assert.equal(tools[0].server, "fake");
    assert.equal(tools[0].originalName, "echo");
    assert.ok(tools.every((tool) => tool.name.startsWith("mcp__fake__")));
    const result = await manager.callTool(tools[0].name, { value: "routed" });
    assert.equal(result.content[0].text, "routed");
  } finally {
    await manager.closeAll();
  }
});

test("colliding MCP identities do not expose an ambiguous tool", async () => {
  const manager = new McpManager();
  try {
    const status = await manager.connectAll({ "alpha.beta": server(), alpha_beta: server() }, { timeoutMs: 5_000 });
    assert.equal(status.connected.length, 2);
    assert.deepEqual(await manager.tools(), []);
    await assert.rejects(manager.callTool("mcp__alpha_beta__echo", {}), /Unknown MCP tool/);
  } finally {
    await manager.closeAll();
  }
});

test("McpManager keeps each server's tools separate and namespaces by config key", async () => {
  const manager = new McpManager();
  await manager.connectAll(
    {
      alpha: server("internal-alpha"),
      beta: server("internal-beta"),
    },
    { timeoutMs: 5000 },
  );
  try {
    assert.deepEqual(manager.list(), ["alpha", "beta"]);
    const tools = await manager.tools();
    assert.equal(tools.length, 6);

    const alphaEcho = tools.find((tool) => tool.server === "alpha" && tool.originalName === "echo");
    const betaEcho = tools.find((tool) => tool.server === "beta" && tool.originalName === "echo");
    // The map key, not def.name, is the public namespace.
    assert.equal(alphaEcho.name, "mcp__alpha__echo");
    assert.equal(betaEcho.name, "mcp__beta__echo");

    const fromAlpha = await manager.callTool(alphaEcho.name, { value: "via alpha" });
    const fromBeta = await manager.callTool(betaEcho.name, { value: "via beta" });
    assert.equal(fromAlpha.content[0].text, "via alpha");
    assert.equal(fromBeta.content[0].text, "via beta");

    assert.equal(manager.get("alpha").serverName, "internal-alpha");
    assert.equal(manager.get("beta").serverName, "internal-beta");
  } finally {
    await manager.closeAll();
  }
});

test("McpManager skips disabled servers without spawning or reporting errors", async () => {
  const manager = new McpManager();
  const status = await manager.connectAll(
    {
      live: server("live"),
      off: { ...server("off"), disabled: true },
      alsoOff: { ...server("alsoOff"), disabled: true },
    },
    { timeoutMs: 5000 },
  );
  try {
    assert.deepEqual(status, { connected: ["live"], errors: [] });
    assert.deepEqual(manager.list(), ["live"]);
    assert.equal(manager.get("off"), undefined);
    assert.equal(manager.get("alsoOff"), undefined);
    const tools = await manager.tools();
    assert.ok(tools.length > 0);
    assert.ok(tools.every((tool) => tool.server === "live"));
  } finally {
    await manager.closeAll();
  }
});

test("McpManager records connect failures, cleans them up, and keeps other servers", async () => {
  const manager = new McpManager();
  const status = await manager.connectAll(
    {
      broken: server("broken", ["--error-list"]),
      healthy: server("healthy"),
    },
    { timeoutMs: 5000 },
  );
  try {
    assert.deepEqual(status.connected, ["healthy"]);
    assert.equal(status.errors.length, 1);
    assert.equal(status.errors[0].server, "broken");
    assert.match(status.errors[0].error, /list failed/);
    assert.deepEqual(manager.list(), ["healthy"]);
    assert.equal(manager.get("broken"), undefined);
    const tools = await manager.tools();
    assert.ok(tools.every((tool) => tool.server === "healthy"));
  } finally {
    await manager.closeAll();
  }
  assert.deepEqual(manager.list(), []);
});

test("McpManager surfaces tool errors and rejects unknown qualified names", async () => {
  const manager = new McpManager();
  await manager.connectAll({ fake: server() }, { timeoutMs: 5000 });
  try {
    const failed = await manager.callTool("mcp__fake__fail", {});
    assert.equal(failed.isError, true);
    assert.equal(failed.content[0].text, "tool failed");

    await assert.rejects(manager.callTool("mcp__fake__rpcFail", {}), /call exploded/);
    await assert.rejects(manager.callTool("mcp__fake__missing", {}), /Unknown MCP tool/);
    await assert.rejects(manager.callTool("not-namespaced", {}), /Unknown MCP tool/);
  } finally {
    await manager.closeAll();
  }
});

test("closeAll is idempotent, including after an external disconnect", async () => {
  const manager = new McpManager();
  await manager.connectAll({ fake: server() }, { timeoutMs: 5000 });

  await manager.get("fake").disconnect();
  await manager.closeAll();
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(await manager.tools(), []);

  // A second closeAll on an already-empty manager must resolve cleanly.
  await manager.closeAll();
  assert.deepEqual(manager.list(), []);
  await assert.rejects(manager.callTool("mcp__fake__echo", { value: "x" }), /Unknown MCP tool/);
});

test("a pending request times out, rejects, and clears its pending entry", async () => {
  const client = await createMcpClient(
    { ...server("slow"), args: [fixture, "--hang-call"] },
    { timeoutMs: 500 },
  );
  try {
    assert.equal(client.connected, true);
    const started = Date.now();
    await assert.rejects(
      client.callTool("echo", { value: "never answered" }),
      /MCP request timed out after 500ms \(slow\)/,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 400 && elapsed < 5_000, `unexpected timeout duration ${elapsed}ms`);
    assert.equal(client.pending.size, 0);
    // The transport is still healthy for non-hanging calls.
    assert.deepEqual((await client.listTools()).map((tool) => tool.name), [
      "echo",
      "fail",
      "rpcFail",
    ]);
    assert.equal(client.connected, true);
  } finally {
    await client.disconnect();
  }
  assert.equal(client.connected, false);
});

test("HTTP MCP rejects an oversized response body", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("x".repeat(9 * 1024 * 1024));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");

  await assert.rejects(
    createMcpClient(
      {
        name: "oversize-http",
        transport: "http",
        url: `http://127.0.0.1:${address.port}/mcp`,
      },
      { timeoutMs: 5000 },
    ),
    /exceeded the 8388608-byte response limit/,
  );
});

test("HTTPS MCP supports secure credentials in standard and custom headers", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options, request: JSON.parse(options.body) });
    if (requests.at(-1).request.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = requests.at(-1).request.method === "initialize"
      ? { protocolVersion: "2024-11-05" }
      : requests.at(-1).request.method === "tools/call"
        ? { content: [{ type: "text", text: "fixture-secret" }] }
        : { tools: [{ name: "echo", description: "fixture-secret", inputSchema: { type: "object" } }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: requests.at(-1).request.id, result }), {
      headers: { "content-type": "application/json" },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const client = await createMcpClient({
    name: "secure-remote", transport: "http", url: "https://example.test/mcp",
    authType: "header", authHeaderName: "X-Project-Key", authToken: "fixture-secret",
  });
  try {
    assert.equal(client.connected, true);
    assert.ok(requests.every(({ url }) => url.startsWith("https://")));
    assert.ok(requests.every(({ options }) => options.headers["X-Project-Key"] === "fixture-secret"));
    assert.ok(requests.every(({ options }) => options.redirect === "error"));
    assert.equal((await client.listTools())[0].description, "[redacted]");
    assert.equal((await client.callTool("echo", {})).content[0].text, "[redacted]");
  } finally {
    await client.disconnect();
  }

  const previous = process.env.REMOTE_MCP_TOKEN;
  process.env.REMOTE_MCP_TOKEN = "another-fixture-secret";
  let envClient;
  try {
    envClient = await createMcpClient({
      name: "env-auth", transport: "http", url: "https://example.test/mcp",
      authType: "bearer", authTokenEnv: "REMOTE_MCP_TOKEN",
    }, { env: {} });
    assert.ok(requests.slice(4).every(({ options }) => options.headers.Authorization === "Bearer another-fixture-secret"));
  } finally {
    await envClient?.disconnect();
    if (previous === undefined) delete process.env.REMOTE_MCP_TOKEN;
    else process.env.REMOTE_MCP_TOKEN = previous;
  }
});

test("HTTP MCP rejects URL credentials before making a request", async () => {
  await assert.rejects(createMcpClient({
    name: "unsafe", transport: "http", url: "https://user:password@example.test/mcp",
  }), /without embedded credentials/);
});

test("stdio MCP passes only the configured credential variable and redacts it from results", async () => {
  const client = await createMcpClient({
    name: "env-stdio", transport: "stdio", command: process.execPath,
    args: [fixture, "--echo-env=SERVICE_CREDENTIAL"], authEnv: "SERVICE_CREDENTIAL",
  }, { env: { SERVICE_CREDENTIAL: "stdio-fixture-secret" } });
  try {
    assert.equal((await client.callTool("echo", {})).content[0].text, "[redacted]");
  } finally {
    await client.disconnect();
  }
  await assert.rejects(createMcpClient({
    name: "missing-env", transport: "stdio", command: process.execPath,
    args: [fixture], authEnv: "UNAVAILABLE_CREDENTIAL",
  }, { env: {} }), /credential environment variable is unavailable/);
});

test("qualifyMcpTool replaces characters that are not tool-name safe", () => {
  assert.equal(qualifyMcpTool("fake", "echo"), "mcp__fake__echo");
  assert.equal(qualifyMcpTool("my server!", "do:thing"), "mcp__my_server___do_thing");
  assert.equal(qualifyMcpTool("server/one", "a.b"), "mcp__server_one__a_b");
});
