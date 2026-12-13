import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { noopTelemetry, otelTelemetry, resolveTelemetry, sanitizeAttributes, telemetryRequested } from "../../src/telemetry/otel.ts";
import { runAgentLoop } from "../../src/core/loop.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";

function fakeApi() {
  const spans = [];
  const api = {
    SpanStatusCode: { ERROR: 2 },
    context: { active: () => ({}) },
    trace: {
      setSpan: (context, span) => ({ parent: span }),
      getTracer: () => ({
        startSpan(name, options, context) {
          const span = { name, attributes: { ...(options?.attributes ?? {}) }, parent: context?.parent, status: undefined, ended: false,
            setAttributes(values) { Object.assign(this.attributes, values); }, setStatus(status) { this.status = status; }, end() { this.ended = true; } };
          spans.push(span);
          return span;
        },
      }),
    },
  };
  return { api, spans };
}

test("attributes are allowlisted and identifier-shaped", () => {
  assert.deepEqual(sanitizeAttributes({
    "penguin.tool.name": "readFile", "gen_ai.request.model": "meta/llama-3.1", "penguin.turn": 2,
    "penguin.prompt": "secret prompt", "penguin.provider": "/home/user/project", "penguin.runtime": "has spaces",
    "penguin.stop_reason": "../escape", "gen_ai.usage.input_tokens": Number.NaN,
  }), { "penguin.tool.name": "readFile", "gen_ai.request.model": "meta/llama-3.1", "penguin.turn": 2 });
});

test("telemetry resolution is opt-in and degrades to a no-op", async () => {
  assert.equal(telemetryRequested({}), false);
  assert.equal(telemetryRequested({ PENGUIN_OTEL: "1" }), true);
  assert.equal(telemetryRequested({ PENGUIN_OTEL: "off" }, true), false);
  assert.equal(telemetryRequested({}, true), true);
  assert.deepEqual((await resolveTelemetry({ enabled: false, version: "t" })).status, { enabled: false, status: "disabled" });
  const missing = await resolveTelemetry({ enabled: true, version: "t", importer: async () => { throw new Error("not installed"); } });
  assert.deepEqual(missing.status, { enabled: true, status: "unavailable" });
  assert.equal(missing.telemetry, noopTelemetry);
  const { api } = fakeApi();
  const active = await resolveTelemetry({ enabled: true, version: "t", importer: async () => ({ default: api }) });
  assert.equal(active.status.status, "active");
});

test("loop spans carry counts and identifiers but never prompts, arguments, results or paths", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-otel-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "notes.txt"), "FILE-CONTENT-SECRET");
  const { api, spans } = fakeApi();
  const steps = [
    { content: "", toolCalls: [{ id: "c1", name: "readFile", args: { path: "notes.txt" } }], finishReason: "tool_calls", model: "m-1",
      usage: { promptTokens: 12, completionTokens: 3 } },
    { content: "ANSWER-TEXT", toolCalls: [], finishReason: "stop", model: "m-1", usage: { promptTokens: 20, completionTokens: 4 } },
  ];
  await runAgentLoop({
    prompt: "PROMPT-SECRET sk-abcdefghijklmnop", workspace: dir, model: "m-1", sandboxManager: new SandboxManager("off", [], dir),
    telemetry: otelTelemetry(api, "test"), provider: { id: "fake", async chat() { return steps.shift(); } },
  });
  assert.deepEqual(spans.map((span) => span.name), ["penguin.run", "penguin.llm.request", "penguin.tool", "penguin.llm.request"]);
  assert.ok(spans.every((span) => span.ended));
  const run = spans[0];
  assert.equal(spans[1].parent, run);
  assert.equal(run.attributes["penguin.turns"], 2);
  assert.equal(run.attributes["gen_ai.usage.input_tokens"], 32);
  assert.equal(spans[2].attributes["penguin.tool.name"], "readFile");
  assert.equal(spans[2].attributes["penguin.tool.outcome"], "ok");
  const serialized = JSON.stringify(spans.map(({ name, attributes }) => ({ name, attributes })));
  for (const forbidden of ["PROMPT-SECRET", "sk-abcdefghijklmnop", "notes.txt", "FILE-CONTENT-SECRET", "ANSWER-TEXT", dir]) {
    assert.equal(serialized.includes(forbidden), false, `${forbidden} leaked into telemetry`);
  }
});

test("failed provider requests record only the error type", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-otel-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { api, spans } = fakeApi();
  class ProviderHttpError extends Error { constructor() { super(`401 for ${dir} with key sk-abcdefghijklmnop`); this.name = "ProviderHttpError"; } }
  await assert.rejects(runAgentLoop({ prompt: "x", workspace: dir, sandboxManager: new SandboxManager("off", [], dir),
    telemetry: otelTelemetry(api, "test"), provider: { id: "fake", async chat() { throw new ProviderHttpError(); } } }));
  const request = spans.find((span) => span.name === "penguin.llm.request");
  assert.deepEqual([request.attributes["error.type"], request.status], ["ProviderHttpError", { code: 2 }]);
  assert.ok(spans.every((span) => span.ended));
  assert.equal(JSON.stringify(spans.map((span) => span.attributes)).includes("sk-"), false);
});
