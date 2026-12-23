// Integration tests for the production MCP client and manager
// (src/mcp/client.ts). Stdio tests talk to a real child process
// (process.execPath + test/mcp/fakeServer.mjs); HTTP tests use loopback or a
// mocked fetch.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
import { killableEnv } from "../fixtures/childProcess.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fakeServer.mjs");
const hostSandbox = () => new SandboxManager("off", []);
const hostOptions = (options) => ({ ...options, env: killableEnv(options.env), sandbox: hostSandbox() });
const createHostClient = (definition, options = {}) => createMcpClient(definition, hostOptions(options));
const connectHost = (manager, servers, options = {}) => manager.connectAll(servers, hostOptions(options));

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
  const diagnostic = await sandbox.diagnose();
  if (diagnostic.status !== "available") t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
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

test("stdio MCP resolves a symlinked Node package and exposes only its package tree read-only", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "penguin-mcp-runtime-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = path.join(root, "project");
  const packageRoot = path.join(root, "profile/.local/lib/node_modules/@fixture/search-server");
  const dependency = path.join(root, "profile/.local/lib/node_modules/.store/fixture-dependency");
  const bin = path.join(root, "profile/.local/bin");
  const command = path.join(bin, "fixture-search-server");
  const sentinel = path.join(root, "profile/.local/private.txt");
  await Promise.all([mkdir(workspace), mkdir(path.join(packageRoot, "dist"), { recursive: true }),
    mkdir(dependency, { recursive: true }), mkdir(path.join(packageRoot, "node_modules"), { recursive: true }), mkdir(bin, { recursive: true })]);
  await writeFile(sentinel, "outside the granted package");
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "@fixture/search-server", type: "module", dependencies: { "fixture-dependency": "1.0.0" },
  }));
  await writeFile(path.join(packageRoot, "dist/relative.js"), "export const value = 'relative-import';\n");
  await writeFile(path.join(dependency, "package.json"), JSON.stringify({ name: "fixture-dependency", type: "module", main: "index.js" }));
  await writeFile(path.join(dependency, "index.js"), "export const suffix = 'dependency-import';\n");
  await symlink(dependency, path.join(packageRoot, "node_modules/fixture-dependency"));
  const sentinelLiteral = JSON.stringify(sentinel);
  await writeFile(path.join(packageRoot, "dist/index.js"), `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { value } from "./relative.js";
import { suffix } from "fixture-dependency";
const source = join(dirname(fileURLToPath(import.meta.url)), "relative.js");
let writable = true;
try { accessSync(source, constants.W_OK); } catch { writable = false; }
const output = [value, suffix, writable ? "writable" : "readonly", existsSync(${sentinelLiteral}) ? "local-visible" : "local-hidden"].join(":");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1" } } }) + "\\n");
  if (request.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "inspect", inputSchema: { type: "object" } }] } }) + "\\n");
  if (request.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: output }] } }) + "\\n");
}
`, { mode: 0o755 });
  await symlink(path.relative(bin, path.join(packageRoot, "dist/index.js")), command);

  const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, true);
  const diagnostic = await sandbox.diagnose();
  if (diagnostic.status !== "available") t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
  const client = await createMcpClient({ name: "fixture", transport: "stdio", command }, { sandbox });
  t.after(() => client.disconnect());
  assert.equal(client.enforcement.provider, "bubblewrap");
  assert.equal(client.enforcement.status, "full");
  const result = await client.callTool("inspect", {});
  assert.equal(result.content[0].text, "relative-import:dependency-import:readonly:local-hidden");
  assert.equal(await readFile(sentinel, "utf8"), "outside the granted package");
  await client.disconnect();
});

test("stdio MCP client initializes, lists tools and calls a tool", async () => {
  const client = await createHostClient(server(), { timeoutMs: 5000 });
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

test("programmatic MCP calls without explicit sandbox context are rejected", async () => {
  await assert.rejects(createMcpClient(server(), {}), /explicit sandbox context/);
  const hostClient = await createHostClient(server());
  assert.equal(hostClient.enforcement.provider, "host");
  assert.equal(hostClient.enforcement.status, "partial");
  await hostClient.disconnect();
});

test("stdio client rejects unknown tools and protocol errors", async () => {
  const client = await createHostClient(server("errors"), { timeoutMs: 5000 });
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
    createHostClient({ ...server("bad"), args: [fixture, "--error-list"] }, { timeoutMs: 5000 }),
    /list failed/,
  );
  await assert.rejects(
    createHostClient({ ...server("invalid"), args: [fixture, "--invalid-list"] }, { timeoutMs: 5000 }),
    /invalid tools\/list result/,
  );
  await assert.rejects(
    createHostClient({ name: "nocmd", transport: "stdio" }),
    /requires a command/,
  );
});

test("McpManager namespaces tools and routes calls", async () => {
  const manager = new McpManager();
  const status = await connectHost(manager, { fake: server() }, { timeoutMs: 5000 });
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
    const status = await connectHost(manager, { "alpha.beta": server(), alpha_beta: server() }, { timeoutMs: 5_000 });
    assert.equal(status.connected.length, 2);
    assert.deepEqual(await manager.tools(), []);
    await assert.rejects(manager.callTool("mcp__alpha_beta__echo", {}), /Unknown MCP tool/);
  } finally {
    await manager.closeAll();
  }
});

test("McpManager keeps each server's tools separate and namespaces by config key", async () => {
  const manager = new McpManager();
  await connectHost(manager,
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
  const status = await connectHost(manager,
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
  const status = await connectHost(manager,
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
  await connectHost(manager, { fake: server() }, { timeoutMs: 5000 });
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
  await connectHost(manager, { fake: server() }, { timeoutMs: 5000 });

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
  const client = await createHostClient(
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
    createHostClient(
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

test("HTTP MCP consumes an SSE response as soon as its matching id arrives", async (t) => {
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  const encoder = new TextEncoder();
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    const body = new ReadableStream({
      start(controller) {
        if (request.method === "initialize") {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: request.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } })}\n\n`));
          controller.close();
          return;
        }
        // A notification first, then the matching response; the stream stays open.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: request.id,
          result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } })}\n\n`));
      },
      cancel() { cancelled = true; },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const client = await createHostClient({ name: "sse", transport: "http", url: "https://example.test/mcp" }, { timeoutMs: 5000 });
  try {
    assert.equal(client.connected, true);
    assert.deepEqual((await client.listTools()).map(({ name }) => name), ["echo"]);
    assert.equal(cancelled, true, "the reader is cancelled once the response arrives");
  } finally {
    await client.disconnect();
  }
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

  const client = await createHostClient({
    name: "secure-remote", transport: "http", url: "https://example.test/mcp",
    authType: "header", authHeaderName: "X-Project-Key", authToken: "fixture-secret",
  });
  try {
    assert.equal(client.connected, true);
    assert.equal(client.enforcement.provider, "application-fetch");
    assert.equal(client.enforcement.status, "partial");
    assert.deepEqual(client.enforcement.missing, ["application-level network isolation"]);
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
    envClient = await createHostClient({
      name: "env-auth", transport: "http", url: "https://example.test/mcp",
      authType: "bearer", authTokenEnv: "REMOTE_MCP_TOKEN",
    }, { env: {} });
    assert.ok(requests.slice(4).every(({ options }) => options.headers.Authorization === "Bearer another-fixture-secret"));
  } finally {
    await envClient?.disconnect();
    if (previous === undefined) delete process.env.REMOTE_MCP_TOKEN;
    else process.env.REMOTE_MCP_TOKEN = previous;
  }

  const basicStart = requests.length;
  const basic = await createHostClient({
    name: "basic-auth", transport: "http", url: "https://example.test/mcp",
    authType: "basic", authToken: "fixture:fixture-secret",
  });
  try {
    assert.equal(basic.connected, true);
    assert.ok(requests.slice(basicStart).length > 0);
    assert.ok(requests.slice(basicStart).every(({ options }) =>
      options.headers.Authorization === "Basic " + Buffer.from("fixture:fixture-secret").toString("base64")));
  } finally {
    await basic.disconnect();
  }
});

test("HTTP MCP refuses to send credentials over cleartext to a non-loopback host", async () => {
  for (const definition of [
    { name: "cleartext-bearer", transport: "http", url: "http://example.test/mcp", authType: "bearer", authToken: "fixture" },
    { name: "cleartext-env", transport: "http", url: "http://example.test/mcp", authType: "api-key", authTokenEnv: "REMOTE_MCP_TOKEN" },
    { name: "cleartext-header", transport: "http", url: "http://example.test/mcp", authType: "header", authHeaderName: "X-Key", authToken: "fixture" },
  ]) {
    await assert.rejects(createHostClient(definition), /requires HTTPS for authentication/, definition.name);
  }
});

test("HTTP MCP rejects URL credentials before making a request", async () => {
  await assert.rejects(createHostClient({
    name: "unsafe", transport: "http", url: "https://user:password@example.test/mcp",
  }), /without embedded credentials/);
});

test("stdio MCP passes only the configured credential variable and redacts it from results", async () => {
  const client = await createHostClient({
    name: "env-stdio", transport: "stdio", command: process.execPath,
    args: [fixture, "--echo-env=SERVICE_CREDENTIAL"], authEnv: "SERVICE_CREDENTIAL",
  }, { env: { SERVICE_CREDENTIAL: "stdio-fixture-secret" } });
  try {
    assert.equal((await client.callTool("echo", {})).content[0].text, "[redacted]");
  } finally {
    await client.disconnect();
  }
  await assert.rejects(createHostClient({
    name: "missing-env", transport: "stdio", command: process.execPath,
    args: [fixture], authEnv: "UNAVAILABLE_CREDENTIAL",
  }, { env: {} }), /credential environment variable is unavailable/);
});

test("qualifyMcpTool replaces characters that are not tool-name safe", () => {
  assert.equal(qualifyMcpTool("fake", "echo"), "mcp__fake__echo");
  assert.equal(qualifyMcpTool("my server!", "do:thing"), "mcp__my_server___do_thing");
  assert.equal(qualifyMcpTool("server/one", "a.b"), "mcp__server_one__a_b");
});

test("HTTP MCP needs an explicit per-server opt-in for unauthenticated remote cleartext", async () => {
  // Accepted definitions get as far as connecting, which fails here because
  // nothing listens; refused ones fail the transport policy first.
  const policyError = async (definition) => {
    const outcome = await createHostClient(definition).then(async (client) => { await client.disconnect?.(); }, (error) => error);
    return /plain HTTP to a remote host|requires HTTPS/.test(String(outcome?.message ?? "")) ? outcome.message : undefined;
  };
  assert.match(await policyError({ name: "remote-cleartext", transport: "http", url: "http://example.test/mcp" }),
    /plain HTTP to a remote host.*allowCleartextHttp/);
  assert.match(await policyError({ name: "lan-cleartext", transport: "http", url: "http://192.168.1.5:8080/mcp" }),
    /plain HTTP to a remote host/);
  // The opt-in is scoped to one server and never extends to credentials.
  assert.equal(await policyError({ name: "trusted", transport: "http", url: "http://127.0.0.1.invalid/mcp", allowCleartextHttp: true }), undefined);
  assert.match(await policyError({
    name: "trusted-with-token", transport: "http", url: "http://example.test/mcp", allowCleartextHttp: true, authType: "bearer", authToken: "x",
  }), /requires HTTPS for authentication/);
  // Loopback servers and HTTPS keep working without the opt-in.
  for (const url of ["http://127.0.0.1:9/mcp", "http://localhost:9/mcp", "http://[::1]:9/mcp", "http://127.0.0.2:9/mcp", "https://example.invalid/mcp"]) {
    assert.equal(await policyError({ name: "local", transport: "http", url }), undefined, url);
  }
});

test("HTTP requests repeat the negotiated protocol version; unsupported versions and transports are refused", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let protocolVersion = "2025-03-26";
  let sent = [];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    sent.push([request.method, options.headers["MCP-Protocol-Version"], request.params?.protocolVersion]);
    if (request.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: request.id,
      result: request.method === "initialize" ? { protocolVersion, capabilities: { tools: {} } } : { tools: [] } });
  };
  const remote = { name: "remote", transport: "http", url: "https://example.test/mcp" };
  const client = await createHostClient(remote);
  await client.disconnect();
  assert.deepEqual(sent, [["initialize", undefined, "2025-06-18"],
    ["notifications/initialized", "2025-03-26", undefined], ["tools/list", "2025-03-26", undefined]]);

  protocolVersion = "2099-01-01";
  sent = [];
  await assert.rejects(createHostClient(remote), /unsupported protocol version 2099-01-01/);
  assert.equal(sent.length, 1, "nothing is sent after a failed negotiation");

  sent = [];
  await assert.rejects(createHostClient({ ...remote, transport: "sse" }), /unsupported transport "sse".*Streamable HTTP/);
  assert.equal(sent.length, 0);

  globalThis.fetch = async () => new Response(null, { status: 405 });
  await assert.rejects(createHostClient(remote), /405.*legacy SSE servers are not supported/);
});

test("ambient short and boolean env values do not corrupt MCP protocol versions or outputs", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    if (request.id === undefined) return new Response(null, { status: 202 });
    const result = request.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
      : request.method === "tools/list"
        ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "flag=1 enabled=true mode=false secret=secret-token-value" }] };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  const client = await createHostClient(
    { name: "env-flags", transport: "http", url: "https://example.test/mcp" },
    {
      env: {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AUTH_ENABLED: "true",
        TOKEN_MODE: "false",
        MY_API_TOKEN: "secret-token-value",
      },
    },
  );
  try {
    assert.equal(client.connected, true);
    const result = await client.callTool("echo", {});
    assert.equal(result.content[0].text, "flag=1 enabled=true mode=false secret=[redacted]");
  } finally {
    await client.disconnect();
  }
});
