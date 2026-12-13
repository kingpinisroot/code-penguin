import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { main } from "../../src/cli.ts";
import { clearSkillActivation, readSkillActivation, setSkillActivation } from "../../src/skills/activation.ts";

test("the CLI applies the global skill choices: off hides a skill and on overrides a configured default", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-skill-activation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const penguinHome = join(root, "penguin");
  const workspace = join(root, "work");
  await Promise.all([mkdir(penguinHome), mkdir(workspace)]);
  const skill = async (folder, id, name) => {
    await mkdir(join(folder, id), { recursive: true });
    await writeFile(join(folder, id, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} helper.\n---\n\nInstructions.\n`);
  };
  await skill(join(home, ".codex", "skills"), "analyze", "Analyze");
  await skill(join(home, ".codex", "skills"), "inspect", "Inspect");

  const prompts = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    prompts.push(JSON.parse(raw).messages.find(({ role }) => role === "system")?.content ?? "");
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  await writeFile(join(penguinHome, "penguin.json"), JSON.stringify({ version: 1,
    model: { provider: "openai-compatible", name: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
    skills: [{ id: "house-style", name: "House Style", description: "Write in house style.", instructions: "House rules.", enabled: false }] }));

  const run = async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdin.end("");
    const code = await main({ argv: ["run", "--json", `--cwd=${workspace}`, "--", "hello"], stdin, stdout, stderr,
      env: { ...process.env, HOME: home, PENGUIN_HOME: penguinHome, CODEX_HOME: "" } });
    assert.equal(code, 0, stderr.read()?.toString());
    return prompts.at(-1);
  };
  const offered = (prompt) => ["analyze", "inspect", "house-style"].filter((id) => prompt.includes(`(${id})`));

  assert.deepEqual(offered(await run()), ["analyze", "inspect"], "penguin.json turns house-style off by default");
  await setSkillActivation(penguinHome, "house-style", true);
  assert.deepEqual(offered(await run()), ["analyze", "inspect", "house-style"], "a saved choice overrides the default");
  await clearSkillActivation(penguinHome, "house-style");
  await setSkillActivation(penguinHome, "analyze", false);
  assert.deepEqual(offered(await run()), ["inspect"], "a global choice hides the skill in the CLI too");
  await clearSkillActivation(penguinHome, "analyze");
  assert.deepEqual(offered(await run()), ["analyze", "inspect"]);
  assert.deepEqual((await readSkillActivation(penguinHome)).skills, {});
});
