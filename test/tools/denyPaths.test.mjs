import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SandboxManager } from "../../src/sandbox/manager.ts";
import { executeTool } from "../../src/tools/index.ts";
import { runAgentLoop } from "../../src/core/loop.ts";

const ENV_CONTENT = "GITHUB_TOKEN=CANARY_ENV\n";
const SECRETS_CONTENT = "CANARY_SECRETS\n";
const ID_RSA_CONTENT = "CANARY_ID_RSA\n";
const NESTED_ENV_CONTENT = "CANARY_NESTED_ENV\n";
const APP_CONTENT = "export const name = 'CANARY_ALLOWED';\n";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "penguin-deny-paths-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "secrets"), { recursive: true });
  await mkdir(join(dir, "nested"), { recursive: true });
  await writeFile(join(dir, ".env"), ENV_CONTENT);
  await writeFile(join(dir, "secrets", "token.txt"), SECRETS_CONTENT);
  await writeFile(join(dir, "id_rsa"), ID_RSA_CONTENT);
  await writeFile(join(dir, "nested", ".env"), NESTED_ENV_CONTENT);
  await writeFile(join(dir, "src", "app.ts"), APP_CONTENT);
  const sandbox = new SandboxManager(
    "workspace-write",
    [".env", "secrets/", "id_rsa"],
    dir,
  );
  const context = {
    workspace: dir,
    isPathDenied: (absolutePath) => sandbox.isPathDenied(absolutePath),
  };
  return { dir, sandbox, context, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function providerFrom(steps) {
  return {
    id: "fake",
    async chat() {
      const step = steps.shift();
      if (!step) throw new Error("fake provider ran out of steps");
      return step();
    },
  };
}

test("SandboxManager.isPathDenied resolves relative paths and honors patterns", async () => {
  const fx = await fixture();
  try {
    const { sandbox, dir } = fx;
    assert.equal(sandbox.isPathDenied(join(dir, ".env")), true);
    assert.equal(sandbox.isPathDenied("nested/.env"), true);
    assert.equal(sandbox.isPathDenied("id_rsa"), true);
    assert.equal(sandbox.isPathDenied("secrets"), true);
    assert.equal(sandbox.isPathDenied("secrets/token.txt"), true);
    assert.equal(sandbox.isPathDenied(join(dir, "secrets", "token.txt")), true);
    assert.equal(sandbox.isPathDenied("src/app.ts"), false);
    assert.equal(sandbox.isPathDenied("nested/.env.example"), false);
    assert.equal(sandbox.isPathDenied(join(dir, "src", "app.ts")), false);
  } finally {
    await fx.cleanup();
  }
});

test("grep omits denied files and directories but finds allowed content", async () => {
  const fx = await fixture();
  try {
    const result = await executeTool("grep", { pattern: "CANARY" }, fx.context);
    const paths = result.matches.map((match) => match.path);
    assert.ok(paths.includes("src/app.ts"), `expected allowed match, got ${paths.join(", ")}`);
    assert.ok(!paths.some((p) => p === ".env" || p.endsWith("/.env")), "denied .env returned");
    assert.ok(!paths.some((p) => p.startsWith("secrets/")), "denied secrets/ returned");
    assert.ok(!paths.includes("id_rsa"), "denied id_rsa returned");
    assert.ok(!result.matches.some((m) => m.content.includes("CANARY_ENV")));
    assert.ok(!result.matches.some((m) => m.content.includes("CANARY_SECRETS")));
    assert.ok(!result.matches.some((m) => m.content.includes("CANARY_ID_RSA")));
    assert.ok(!result.matches.some((m) => m.content.includes("CANARY_NESTED_ENV")));

    // A denied search root is rejected rather than silently returning nothing.
    await assert.rejects(
      executeTool("grep", { pattern: "CANARY", path: ".env" }, fx.context),
      /access denied/i,
    );
  } finally {
    await fx.cleanup();
  }
});

test("glob and listFiles omit denied files and directories", async () => {
  const fx = await fixture();
  try {
    const globbed = await executeTool("glob", { pattern: "**/*" }, fx.context);
    assert.ok(globbed.matches.includes("src/app.ts"));
    assert.ok(!globbed.matches.some((p) => p === ".env" || p.endsWith("/.env")));
    assert.ok(!globbed.matches.some((p) => p === "id_rsa"));
    assert.ok(!globbed.matches.some((p) => p === "secrets" || p.startsWith("secrets/")));

    const listed = await executeTool("listFiles", {}, fx.context);
    assert.ok(listed.entries.includes("src/app.ts"));
    assert.ok(!listed.entries.some((p) => p === ".env" || p.endsWith("/.env")));
    assert.ok(!listed.entries.some((p) => p === "id_rsa"));
    assert.ok(!listed.entries.some((p) => p === "secrets/" || p.startsWith("secrets/")));
  } finally {
    await fx.cleanup();
  }
});

test("applyPatch rejects Move to a denied path before touching files", async () => {
  const fx = await fixture();
  try {
    await writeFile(join(fx.dir, "notes.txt"), "hello\n");
    const patch = [
      "*** Begin Patch",
      "*** Update File: notes.txt",
      "*** Move to: .env",
      "@@ -1,1 +1,1 @@",
      "-hello",
      "+replaced",
      "*** End Patch",
    ].join("\n");
    await assert.rejects(
      executeTool("applyPatch", { patch }, fx.context),
      /access denied/i,
    );
    assert.equal(await readFile(join(fx.dir, ".env"), "utf8"), ENV_CONTENT);
    assert.equal(await readFile(join(fx.dir, "notes.txt"), "utf8"), "hello\n");
  } finally {
    await fx.cleanup();
  }
});

test("agent loop passes the sandbox deny predicate to recursive tools", async () => {
  const fx = await fixture();
  try {
    const provider = providerFrom([
      () => ({
        content: "searching",
        toolCalls: [{ id: "grep-1", name: "grep", args: { pattern: "CANARY" } }],
        finishReason: "tool_calls",
      }),
      () => ({ content: "done", toolCalls: [], finishReason: "stop" }),
    ]);
    const result = await runAgentLoop({
      prompt: "find canaries",
      workspace: fx.dir,
      provider,
      sandboxManager: fx.sandbox,
      maxTurns: 3,
    });
    const toolMessage = result.messages.find((message) => message.role === "tool");
    assert.ok(toolMessage, "expected a tool result message");
    const payload = JSON.parse(toolMessage.content);
    assert.ok(!payload.error, `unexpected tool error: ${payload.error}`);
    assert.deepEqual(payload.matches.map((match) => match.path), ["src/app.ts"]);

    // Normal reads inside the workspace still work with a deny predicate.
    const read = await executeTool("readFile", { path: "src/app.ts" }, fx.context);
    assert.match(read.content, /CANARY_ALLOWED/);
    assert.ok(read.content.includes("CANARY_ALLOWED"));
  } finally {
    await fx.cleanup();
  }
});
