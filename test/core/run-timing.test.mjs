import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { measureSandboxSetup, runTiming } from "../../src/core/run-timing.ts";

test("sandbox setup is measured on failure and isolated across concurrent runs", async () => {
  const a = { sandboxSetupMs: 0 };
  const b = { sandboxSetupMs: 0 };
  await Promise.all([
    runTiming.run(a, () => assert.rejects(measureSandboxSetup(async () => {
      await delay(15);
      throw new Error("setup error");
    }), /setup error/)),
    runTiming.run(b, async () => { await delay(20); }),
  ]);
  assert.ok(a.sandboxSetupMs > 0);
  assert.equal(b.sandboxSetupMs, 0);
  assert.equal(runTiming.getStore(), undefined);
});
