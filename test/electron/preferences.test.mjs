import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Outside Electron the `electron` package has no `app` or `safeStorage`, so this stub takes its place.
const stub = `data:text/javascript,${encodeURIComponent(`
  export const app = { getPath: () => process.env.PENGUIN_TEST_USER_DATA };
  export const safeStorage = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (text) => Buffer.from("enc:" + text), decryptString: (data) => data.toString().slice(4) };
`)}`;
register(`data:text/javascript,${encodeURIComponent(`
  export const resolve = (specifier, context, next) => specifier === "electron"
    ? { url: ${JSON.stringify(stub)}, format: "module", shortCircuit: true } : next(specifier, context);
`)}`);
const { createPreferencesStore } = await import("../../src/electron/keyring.ts");
const { damagedPreferencesNotice } = await import("../../src/electron/preferences-file.ts");

const encrypted = (text) => Buffer.from("enc:" + text).toString("base64");
const token = (name) => ({ accessToken: `access-${name}`, refreshToken: `refresh-${name}`, tokenEndpoint: "https://auth.example.invalid/token", clientId: "fixture" });
const provider = { id: "profile-one", label: "One", baseUrl: "https://api.example.invalid/v1", models: ["m"], encrypted: encrypted("sk-fixture-key") };

async function openProfile(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "penguin-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "profile");
  process.env.PENGUIN_TEST_USER_DATA = dir;
  await mkdir(dir);
  await mkdir(join(root, "home"));
  const warn = t.mock.method(console, "warn", () => {});
  return {
    dir, warn, file: join(dir, "preferences.json"),
    open: () => createPreferencesStore({ penguinHome: join(root, "home"), autostartFile: join(root, "autostart.desktop"),
      startAtLoginAvailable: () => true, setStartAtLogin: async () => {}, isTrayVisible: () => false, ...overrides }),
    read: async () => JSON.parse(await readFile(join(dir, "preferences.json"), "utf8")),
  };
}

test("overlapping saves keep every change and leave one valid, private file", async (t) => {
  const profile = await openProfile(t);
  const { preferences, persist, getPrefs } = await profile.open();
  for (let index = 0; index < 40; index++) {
    // The settings page, a token refresh of a running chat, and the main process opening a folder.
    await Promise.all([
      preferences.save({ kind: "appearance", accent: index % 2 ? "blue" : "rose" }, null),
      preferences.saveMcpOAuth("docs", token(index), null),
      persist((next) => { next.workspace = `/work/${index}`; }),
      preferences.save({ kind: "composer", enterToSend: String(index % 2 === 0) }, null),
    ]);
    const saved = await profile.read();
    assert.deepEqual([saved.appearance.accent, saved.workspace, saved.defaults.enterToSend], [index % 2 ? "blue" : "rose", `/work/${index}`, index % 2 === 0]);
    assert.equal((await preferences.mcpOAuth("docs", null)).refreshToken, `refresh-${index}`);
    assert.deepEqual(saved, JSON.parse(JSON.stringify(getPrefs())));
  }
  assert.deepEqual(await readdir(profile.dir), ["preferences.json"]);
  assert.equal((await stat(profile.file)).mode & 0o777, 0o600);
});

test("legacy MCP edits preserve Muse sharing only for the same endpoint", async (t) => {
  const { preferences } = await (await openProfile(t)).open();
  const save = async (extra) => {
    await preferences.save({ kind: "mcp", name: "docs", transport: "http", url: "https://docs.example/mcp", authType: "", ...extra }, null);
    return preferences.get(null).mcp.docs.shareWithRuntimes;
  };
  assert.deepEqual(await save({ shareWithRuntimes: ["muse", "opencode"] }), ["opencode", "muse"]);
  assert.deepEqual(await save({}), ["opencode", "muse"]);
  assert.equal(await save({ url: "https://different.example/mcp" }), undefined);
  assert.deepEqual(await save({ shareWithRuntimes: "muse" }), ["muse"]);
  assert.equal(await save({ shareWithRuntimes: [] }), undefined);
  await assert.rejects(save({ shareWithRuntimes: ["unknown"] }), /Muse Code/);
});

test("an MCP server keeps its tool call limit until an update changes or clears it", async (t) => {
  const { preferences } = await (await openProfile(t)).open();
  const save = async (extra) => {
    await preferences.save({ kind: "mcp", name: "build", transport: "stdio", command: "build-mcp", args: "", authEnv: "", ...extra }, null);
    return preferences.get(null).mcp.build.timeoutMs;
  };
  assert.equal(await save({}), undefined);
  assert.equal(await save({ timeoutMs: 600_000 }), 600_000);
  assert.equal(await save({ args: "--fast" }), 600_000);
  for (const timeoutMs of [10, "600000", 1e9]) await assert.rejects(save({ timeoutMs }), /between 1 second and 1 hour/);
  assert.equal(await save({ timeoutMs: "" }), undefined);
});

test("a change that fails is not saved, is taken back, and does not stop later ones", { skip: process.getuid?.() === 0 }, async (t) => {
  const autostart = [];
  const profile = await openProfile(t, { setStartAtLogin: async (enabled) => { autostart.push(enabled); } });
  const { preferences } = await profile.open();
  await Promise.all([
    assert.rejects(preferences.save({ kind: "appearance", accent: "no such color" }, null), /supported appearance/),
    preferences.save({ kind: "appearance", accent: "blue" }, null),
  ]);
  const before = await readFile(profile.file, "utf8");
  await chmod(profile.dir, 0o500);
  t.after(() => chmod(profile.dir, 0o700).catch(() => {}));
  await assert.rejects(preferences.save({ kind: "background", startAtLogin: true }, null), { code: "EACCES" });
  await chmod(profile.dir, 0o700);
  assert.deepEqual(autostart, [true, false]);
  assert.equal(await readFile(profile.file, "utf8"), before);
  await preferences.save({ kind: "appearance", theme: "dark" }, null);
  assert.deepEqual([(await profile.read()).appearance.theme, (await profile.read()).appearance.accent], ["dark", "blue"]);
});

test("a damaged file is moved aside unchanged, reported once, and the app starts", async (t) => {
  const whole = JSON.stringify({ workspace: "/w", providers: [provider] }, null, 2);
  const profile = await openProfile(t);
  const asides = new Set();
  for (const content of [whole.slice(0, -40), "", "\0\0\0", "null", "[]", '"text"', '{"projects":"x"}', '{"providers":"x"}', '{"mcpServers":{"docs":7}}', '{"workspace":7}']) {
    await rm(profile.file, { force: true });
    await writeFile(profile.file, content, { mode: 0o640 });
    const { damaged, preferences } = await profile.open();
    assert.ok(damaged, content);
    asides.add(damaged.file);
    assert.equal(await readFile(damaged.file, "utf8"), content);
    assert.equal((await stat(damaged.file)).mode & 0o777, 0o640);
    assert.equal((await stat(profile.file)).mode & 0o777, 0o600);
    assert.ok(damagedPreferencesNotice(damaged).detail.includes(damaged.file));
    await preferences.save({ kind: "appearance", theme: "dark" }, null);
    assert.equal((await profile.open()).damaged, undefined);
    assert.equal((await profile.read()).appearance.theme, "dark");
  }
  // Every damaged file has its own name, and nothing else is left behind.
  assert.deepEqual((await readdir(profile.dir)).sort(), ["preferences.json", ...[...asides].map((file) => file.slice(profile.dir.length + 1))].sort());
  assert.doesNotMatch(JSON.stringify(profile.warn.mock.calls.map((call) => call.arguments)), /profile-one|encrypted|text/);
});

test("API keys that can still be read survive the damage, and the notice says when some cannot", async (t) => {
  const profile = await openProfile(t);
  const intact = { workspace: "/w", providers: [provider], mcpServerOAuth: { docs: { encrypted: encrypted(JSON.stringify({ accessToken: "a" })) } }, mcpServers: { docs: { transport: "http" } } };
  // What overlapping saves left behind: a complete file, then the end of a longer one.
  const overlapped = JSON.stringify(intact, null, 2) + '\n    "encrypted": "AAAA"\n  }\n}';
  for (const [content, keysLost] of [
    [overlapped, false],
    [JSON.stringify({ ...intact, projects: "x", appearance: 3 }), false],
    [JSON.stringify({ ...intact, providers: [null, provider] }), true],
  ]) {
    await writeFile(profile.file, content);
    const { damaged, preferences } = await profile.open();
    assert.equal(damaged.keysLost, keysLost);
    assert.match(damagedPreferencesNotice(damaged).detail, keysLost ? /could not all be read.*Add the missing ones again/ : /were kept/);
    assert.equal(await preferences.key("profile-one"), "sk-fixture-key");
    assert.equal((await preferences.mcpOAuth("docs", null)).accessToken, "a");
  }
  await writeFile(profile.file, overlapped.slice(0, 60));
  assert.equal((await profile.open()).damaged.keysLost, true);
});

test("a file that is intact or cannot be opened is left alone", { skip: process.getuid?.() === 0 }, async (t) => {
  const profile = await openProfile(t);
  // Written by hand, with a null and a field this version does not know.
  await writeFile(profile.file, JSON.stringify({ providers: [provider], skills: null, future: [1] }));
  const { damaged, getPrefs } = await profile.open();
  assert.equal(damaged, undefined);
  assert.deepEqual(getPrefs().future, [1]);
  await chmod(profile.file, 0);
  await assert.rejects(profile.open(), { code: "EACCES" });
  assert.deepEqual(await readdir(profile.dir), ["preferences.json"]);
});
