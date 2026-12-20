// Own skill icons: agents/openai.yaml and conventional files, for discovered
// skills and OpenAI plugin skills, and the route that serves them.
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { commandCatalog } from "../../src/desktop/chat.ts";
import { buildSkillCatalog } from "../../src/desktop/skill-catalog.ts";
import { handleSkillRoute } from "../../src/desktop/skills-api.ts";
import { readPluginManifest } from "../../src/plugins/index.ts";
import { discoverCodexSkills } from "../../src/skills/codex.ts";
import { declaredSkillIcons, findSkillIcon } from "../../src/skills/icon.ts";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
const UNSAFE = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const manifest = (name) => `---\nname: ${name}\ndescription: ${name} skill.\n---\n\nInstructions.\n`;
const yaml = (icons) => `interface:\n  display_name: "Demo"\n${Object.entries(icons).map(([key, value]) => `  icon_${key}: ${value}\n`).join("")}`;

async function temp(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "penguin-skill-icons-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function files(root, entries) {
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

test("openai.yaml icons are read only from the interface block, large first", () => {
  assert.deepEqual(declaredSkillIcons(yaml({ small: '"./assets/s.svg"', large: "'./assets/l.png' # logo" })), ["./assets/l.png", "./assets/s.svg"]);
  assert.deepEqual(declaredSkillIcons("interface: # ui\r\n    icon_small: assets/s.svg   # note\r\n"), ["assets/s.svg"]);
  assert.deepEqual(declaredSkillIcons("# c\npolicy:\n  icon_small: a.svg\ninterface:\n  nested:\n    icon_small: b.svg\n\ndependencies:\n  icon_large: c.png\n"), []);
  for (const text of ["", "icon_small: a.svg\n", "interface:\n  icon_small:\n  icon_large: \"\"\n", "interface: {icon_small: a.svg}\n"]) {
    assert.deepEqual(declaredSkillIcons(text), [], text);
  }
  // An overlong line is skipped instead of slowing the scan down.
  assert.deepEqual(declaredSkillIcons(`interface:\n  icon_small: a${" ".repeat(200_000)}b\n  icon_large: l.png\n`), ["l.png"]);
});

test("discovered skills use their declared icon, then a conventional one, and never an unsafe file", async (t) => {
  const root = await temp(t);
  const home = path.join(root, "home");
  const skills = path.join(home, ".codex/skills");
  const add = (id, entries) => files(path.join(skills, id), { "SKILL.md": manifest(id), ...entries });
  await writeFile(path.join(root, "outside.svg"), SVG);
  await add("declared", { "agents/openai.yaml": yaml({ small: '"./assets/s.svg"', large: '"./assets/l.png"' }), "assets/s.svg": SVG, "assets/l.png": PNG, "assets/icon.svg": SVG });
  await add("small-only", { "agents/openai.yaml": yaml({ small: "assets/s.svg", large: "assets/missing.png" }), "assets/s.svg": SVG });
  await add("convention", { "assets/icon.png": PNG });
  await add("invalid-declared", { "agents/openai.yaml": yaml({ large: "assets/l.png", small: "assets/s.svg" }), "assets/l.png": SVG, "assets/s.svg": UNSAFE, "assets/icon.svg": SVG });
  await add("plain", {});
  await add("remote", { "agents/openai.yaml": yaml({ small: '"https://example.com/s.svg"', large: '"//example.com/l.png"' }) });
  await add("embedded", { "agents/openai.yaml": yaml({ small: '"data:image/svg+xml,x.svg"', large: `"file://${root}/outside.svg"` }) });
  await add("absolute", { "agents/openai.yaml": yaml({ small: `"${root}/outside.svg"` }) });
  await add("escape", { "agents/openai.yaml": yaml({ small: '"../declared/assets/s.svg"', large: '"assets/../../declared/assets/l.png"' }) });
  await add("huge", { "assets/icon.png": Buffer.concat([PNG, Buffer.alloc(256 * 1024)]) });
  await add("linked", { "agents/openai.yaml": yaml({ small: "assets/s.svg" }), "assets/.keep": "" });
  await symlink(path.join(root, "outside.svg"), path.join(skills, "linked/assets/s.svg"));
  await link(path.join(root, "outside.svg"), path.join(skills, "linked/assets/icon.svg"));
  await add("denied", { "assets/icon.svg": SVG, "assets/icon.png": PNG });

  const found = await discoverCodexSkills({ workspace: root, env: { HOME: home },
    isPathDenied: (file) => file === path.join(skills, "denied/assets/icon.svg") });
  assert.deepEqual(Object.fromEntries(found.map(({ id, iconPath }) => [id, iconPath])), {
    absolute: undefined, convention: "assets/icon.png", declared: "assets/l.png", denied: "assets/icon.png", embedded: undefined,
    escape: undefined, huge: undefined, "invalid-declared": "assets/icon.svg", linked: undefined, plain: undefined,
    remote: undefined, "small-only": "assets/s.svg",
  });
});

test("OpenAI plugin skills may share icons inside the plugin; Claude plugins keep the conventional files", async (t) => {
  const root = await temp(t);
  await writeFile(path.join(root, "outside.svg"), SVG);
  const skills = {
    "assets/logo.png": PNG, "assets/icon.svg": SVG,
    "skills/shared/SKILL.md": manifest("shared"), "skills/shared/agents/openai.yaml": `${yaml({ small: '"../../assets/logo.png"' })}policy:\n  allow_implicit_invocation: false\n`,
    "skills/sibling/SKILL.md": manifest("sibling"), "skills/sibling/agents/openai.yaml": yaml({ large: '"../own/assets/icon.svg"' }),
    "skills/own/SKILL.md": manifest("own"), "skills/own/assets/icon.svg": SVG,
    "skills/escape/SKILL.md": manifest("escape"), "skills/escape/agents/openai.yaml": yaml({ small: '"../../../outside.svg"' }),
    "skills/unsafe/SKILL.md": manifest("unsafe"), "skills/unsafe/assets/icon.svg": UNSAFE,
  };
  const icons = async (directory) => {
    const plugin = await readPluginManifest(directory);
    assert.equal(plugin.iconPath, "assets/icon.svg");
    return { plugin, icons: Object.fromEntries(plugin.skills.map(({ id, iconPath }) => [id.split(":")[1], iconPath])) };
  };
  const openai = await icons(await files(path.join(root, "openai"), { ".codex-plugin/plugin.json": JSON.stringify({ name: "kit", skills: "./skills/" }), ...skills }));
  assert.deepEqual(openai.icons, { escape: undefined, own: "skills/own/assets/icon.svg", shared: "assets/logo.png",
    sibling: "skills/own/assets/icon.svg", unsafe: undefined });
  assert.equal(openai.plugin.skills.find(({ id }) => id === "kit:shared").allowImplicit, false, "the policy still applies");
  const claude = await icons(await files(path.join(root, "claude"), { ".claude-plugin/plugin.json": JSON.stringify({ name: "kit" }), ...skills }));
  assert.deepEqual(claude.icons, { escape: undefined, own: "skills/own/assets/icon.svg", shared: undefined, sibling: undefined, unsafe: undefined });

  // A skill without a usable icon of its own shows the plugin's.
  const installed = { ...openai.plugin, enabled: true, grantedPermissions: openai.plugin.permissions };
  const commands = new Map(commandCatalog([], [installed]).map((command) => [command.name, command.iconUrl]));
  assert.equal(commands.get("kit:unsafe"), "/api/plugins/icon?id=kit&path=assets%2Ficon.svg");
  assert.equal(commands.get("kit:shared"), "/api/plugins/icon?id=kit&path=assets%2Flogo.png");
});

test("the catalog, slash commands and icon route show a discovered skill's icon only while it is trusted and unchanged", async (t) => {
  const root = await temp(t);
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  const project = await files(path.join(repo, ".agents/skills/repo-skill"), { "SKILL.md": manifest("repo-skill"), "assets/icon.svg": SVG });
  await files(path.join(home, ".agents/skills/mine"), { "SKILL.md": manifest("mine"), "assets/icon.png": PNG });
  await files(path.join(home, ".agents/skills/hidden"), { "SKILL.md": manifest("hidden"), "assets/icon.png": PNG });
  await files(path.join(home, ".agents/skills/plain"), { "SKILL.md": manifest("plain") });

  let trustProject = true;
  const user = [{ id: "hidden", name: "Hidden", description: "", instructions: "Mine.", enabled: true }];
  const discover = () => discoverCodexSkills({ workspace: repo, trustProject, env: { HOME: home } });
  const catalog = async (projectId) => ({ detail: () => undefined, skills: buildSkillCatalog({ configured: [], user, plugins: [], shadowed: [],
    discovered: await discover(), activation: { version: 1, skills: {} }, projectChoices: {}, resolved: [], projectId: projectId ?? undefined }) });
  const server = createServer((request, response) => {
    handleSkillRoute(request, response, new URL(request.url, "http://localhost"), { catalog }).then((handled) => {
      if (!handled) response.writeHead(405).end();
    }, (error) => response.writeHead(error.status ?? 500).end(error.code));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const get = (url, method = "GET") => fetch(`http://127.0.0.1:${server.address().port}${url}`, { method });

  const entries = Object.fromEntries((await catalog("project-1")).skills.map((skill) => [skill.id, skill]));
  const { iconUrl } = entries.mine;
  assert.match(iconUrl, /^\/api\/skills\/mine\/icon\?v=[a-f0-9]{16}$/);
  assert.match(entries["repo-skill"].iconUrl, /^\/api\/skills\/repo-skill\/icon\?v=[a-f0-9]{16}&projectId=project-1$/);
  assert.deepEqual([entries.plain.iconUrl, entries.hidden.iconUrl], [undefined, undefined], "initials stay for skills without an icon");
  // The renderer accepts exactly these URLs.
  const source = await readFile(new URL("../../src/desktop/app.js", import.meta.url), "utf8");
  const pattern = new RegExp(/const pluginIconPattern = \/(.+)\/;/.exec(source)[1]);
  for (const url of [iconUrl, entries["repo-skill"].iconUrl, "/api/plugins/icon?id=kit&path=a.svg", "/api/plugins/claude-local/icon?key=a%40b"]) assert.match(url, pattern);
  for (const url of [`https://example.com${iconUrl}`, "/api/skills/../x/icon?v=1", "/api/skills/a/b/icon?v=1", "/api/skills/mine?v=1", `${iconUrl}#x`]) assert.doesNotMatch(url, pattern);

  const commands = new Map(commandCatalog([...user, ...await discover()], [], "project-1").map((command) => [command.name, command]));
  assert.equal(commands.get("mine").iconUrl, iconUrl);
  assert.equal(commands.get("repo-skill").iconUrl, entries["repo-skill"].iconUrl);
  assert.equal(commands.get("plain").iconUrl, undefined);
  assert.equal(commandCatalog([{ ...user[0], id: "fake", sourcePath: "/x/SKILL.md", iconPath: "a.svg" }], []).find(({ name }) => name === "fake").iconUrl, undefined);

  const served = await get(iconUrl);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.equal(served.headers.get("x-content-type-options"), "nosniff");
  assert.match(served.headers.get("content-security-policy"), /default-src 'none'.*sandbox/);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
  assert.equal((await get(entries["repo-skill"].iconUrl)).headers.get("content-type"), "image/svg+xml");
  for (const url of ["/api/skills/mine/icon", "/api/skills/mine/icon?v=0000000000000000", iconUrl.replace("mine", "plain"), iconUrl.replace("mine", "hidden"),
    iconUrl.replace("mine", "missing"), iconUrl.replace("mine", "..%2Fmine")]) assert.equal((await get(url)).status, 404, url);
  assert.equal((await get(iconUrl, "DELETE")).status, 405);

  trustProject = false;
  const untrusted = (await catalog()).skills.find(({ id }) => id === "repo-skill");
  assert.deepEqual([untrusted.state, untrusted.iconPath, untrusted.iconUrl], ["untrusted", undefined, undefined]);
  assert.equal((await get(entries["repo-skill"].iconUrl)).status, 404, "revoked trust stops serving the icon");
  trustProject = true;
  await writeFile(path.join(project, "assets/icon.svg"), UNSAFE);
  assert.equal((await get(entries["repo-skill"].iconUrl)).status, 404, "the content is checked again");
  assert.equal(await findSkillIcon(path.join(root, "gone"), "."), undefined);
});
