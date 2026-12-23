import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killableEnv } from "../fixtures/childProcess.mjs";

const execFileAsync = promisify(execFile);
const root = path.dirname(fileURLToPath(import.meta.url));
const sessionsModule = pathToFileURL(path.resolve(root, "../../src/sessions/index.ts")).href;
const { createSession, loadSession } = await import(sessionsModule);

test("concurrent Node processes append without losing session events", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-session-lock-"));
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-session-workspace-"));
  try {
    const session = await createSession({ workspace, model: "mock", projectId: "test-project", penguinHome: home });
    const worker = "const { loadSession, appendSessionEvent } = await import(" + JSON.stringify(sessionsModule) + ");\n" +
      "const [id, penguinHome, content] = process.argv.slice(1);\n" +
      "const session = await loadSession({ id, penguinHome });\n" +
      "await appendSessionEvent(session, { type: \"user\", role: \"user\", content });";
    const values = Array.from({ length: 8 }, (_, index) => "worker-" + index);
    await Promise.all(values.map((value) => execFileAsync(process.execPath, [
      "--import", "tsx", "--input-type=module", "--eval", worker, session.id, home, value,
    ], { env: killableEnv(), timeout: 10_000 })));
    const loaded = await loadSession({ id: session.id, penguinHome: home });
    assert.deepEqual(loaded.events.map((event) => event.content).sort(), values);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
