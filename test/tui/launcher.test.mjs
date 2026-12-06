import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../../dist/penguin.mjs";

test("the TUI launcher passes Bun a working Node backend entry", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "penguin-tui-launcher-"));
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const previous = process.argv[1];
  process.argv[1] = path.join(repo, "bin", "penguin.js");
  try {
    // Stand in for Bun so the base Node test suite can exercise the real CLI entry.
    const output = path.join(tmp, "replies.ndjson");
    await writeFile(path.join(tmp, "bun"), `#!/bin/bash
set -eu
if [[ "$1" == --version ]]; then echo "$PENGUIN_TEST_BUN_VERSION"; exit; fi
coproc AGENT { exec "$PENGUIN_TEST_NODE" "$PENGUIN_BACKEND_ENTRY" tui-backend; }
pid=$AGENT_PID
exec 3<&"\${AGENT[0]}" 4>&"\${AGENT[1]}"
read -r -t 5 ready <&3
printf '%s\\n' '{"id":"hello-1","type":"hello"}' >&4
read -r -t 5 hello <&3
printf '%s\\n' '{"id":"stop-1","type":"shutdown"}' >&4
read -r -t 5 stopped <&3
exec 4>&-
wait "$pid"
printf '%s\\n' "$ready" "$hello" "$stopped" > "$PENGUIN_TEST_OUTPUT"
`, { mode: 0o700 });
    const env = { ...process.env, PATH: tmp, PENGUIN_TEST_BUN_VERSION: "1.4.5", PENGUIN_TEST_NODE: process.execPath, PENGUIN_TEST_OUTPUT: output };
    delete env.PENGUIN_BACKEND_ENTRY;
    delete env.PENGUIN_TUI_ROOT;
    const options = {
      argv: ["tui"], env, cwd: repo, penguinHome: tmp,
      stdin: Object.assign(new PassThrough(), { isTTY: true }),
      stdout: Object.assign(new PassThrough(), { isTTY: true }),
      stderr: new PassThrough(),
    };
    assert.equal(await main({ ...options, env: { ...env, PENGUIN_TEST_BUN_VERSION: "1.4.4" } }), 1);
    const code = await main(options);
    assert.equal(code, 0);
    assert.deepEqual((await readFile(output, "utf8")).trim().split("\n").map(JSON.parse), [
      { type: "event", event: "ready", data: { version: 1 } },
      { id: "hello-1", type: "result", data: { version: 1 } },
      { id: "stop-1", type: "result", data: { stopped: true } },
    ]);
  } finally {
    process.argv[1] = previous;
    await rm(tmp, { recursive: true, force: true });
  }
});
