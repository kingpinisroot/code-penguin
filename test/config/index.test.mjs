// PENGUIN: config layer tests (node:test + assert, imports TS sources directly).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  loadConfig,
  deepMerge,
  getConfigValue,
  setConfigValue,
  saveProjectConfig,
  readUserSettings,
  saveUserConfig,
  DEFAULT_CONFIG,
  ConfigError,
  untrustedProjectSettings,
  TRUSTED_PROJECTS_FILE_NAME,
  TRUST_LIMITS,
  normalizeTrustFolder,
  projectTrust,
  readTrustedProjects,
  setProjectTrust,
  trustFromEnvironment,
} from "../../src/config/index.ts";
import { resolveProvider } from "../../src/llm/provider.ts";
import "../../src/llm/registry.ts";

const tmpDirs = [];
function tmpDir(prefix = "penguin-config-test-") {
  const d = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  tmpDirs.push(d);
  return d;
}

test.after(async () => {
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("deepMerge merges objects and replaces arrays/scalars", () => {
  const target = { a: { x: 1, y: 2 }, b: [1, 2], c: 3 };
  const source = { a: { y: 20, z: 30 }, b: [9], c: 4, d: 5 };
  const result = deepMerge(target, source);
  assert.deepEqual(result, {
    a: { x: 1, y: 20, z: 30 },
    b: [9],
    c: 4,
    d: 5,
  });
  assert.deepEqual(target, { a: { x: 1, y: 2 }, b: [1, 2], c: 3 });
});

test("DEFAULT_CONFIG has required defaults", () => {
  assert.equal(DEFAULT_CONFIG.version, 1);
  assert.equal(DEFAULT_CONFIG.model.provider, "deepseek");
  assert.equal(DEFAULT_CONFIG.model.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(DEFAULT_CONFIG.model.name, "deepseek-chat");
  assert.equal(DEFAULT_CONFIG.model.apiKeyEnv, "PENGUIN_API_KEY");
  assert.equal(DEFAULT_CONFIG.permissions.default, "ask");
  assert.equal(DEFAULT_CONFIG.sandbox.mode, "workspace-write");
  assert.ok(DEFAULT_CONFIG.sandbox.denyPaths.includes(".env"));
  assert.equal(DEFAULT_CONFIG.sandbox.network, "blocked");
  assert.equal(DEFAULT_CONFIG.sandbox.allowExternalMcp, false);
});

test("loadConfig returns defaults when no files exist", async () => {
  const home = tmpDir();
  const config = await loadConfig({ penguinHome: home });
  assert.equal(config.model.provider, "deepseek");
  assert.equal(config.permissions.default, "ask");
});

test("loadConfig treats an untrusted project config as presentation-only", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, "penguin.json"),
    JSON.stringify({ model: { name: "user-model", temperature: 0.5 } }),
  );
  await fs.mkdir(path.join(workspace, ".penguin"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, ".penguin", "settings.json"),
  JSON.stringify({
    model: { name: "project-model" },
    permissions: { default: "deny" },
    ui: { verbose: false },
  }),
  );

  const config = await loadConfig({ penguinHome: home, workspace });
  assert.equal(config.model.name, "user-model"); // project provider/model ignored
  assert.equal(config.model.temperature, 0.5);
  assert.equal(config.permissions.default, "ask"); // project cannot loosen policy
  assert.equal(config.ui.verbose, false); // safe presentation option still applies
  assert.equal(config.model.baseUrl, "https://api.deepseek.com/v1"); // default
});

test("loadConfig applies restricted project options only with explicit trust", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, "penguin.json"),
    JSON.stringify({ model: { name: "user-model", temperature: 0.5 } }),
  );
  await fs.mkdir(path.join(workspace, ".penguin"), { recursive: true });
  await fs.writeFile(
    path.join(workspace, ".penguin", "settings.json"),
    JSON.stringify({ model: { name: "project-model" }, permissions: { default: "deny" } }),
  );

  const config = await loadConfig({ penguinHome: home, workspace, trustProject: true });
  assert.equal(config.model.name, "project-model");
  assert.equal(config.model.temperature, 0.5);
  assert.equal(config.permissions.default, "deny");
});

test("loadConfig CLI overrides win over files", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const config = await loadConfig({
    penguinHome: home,
    workspace,
    overrides: { model: { name: "cli-model" } },
  });
  assert.equal(config.model.name, "cli-model");
  assert.equal(config.model.provider, "deepseek");
});

test("the default endpoint and model only apply to the default provider", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const load = async (model, options = {}) => {
    await fs.writeFile(path.join(home, "penguin.json"), JSON.stringify({ model, profiles: {
      claude: { model: { provider: "anthropic" } }, deepseek: { model: { provider: "deepseek" } } } }));
    const { model: { provider, baseUrl, name, apiKeyEnv } } = await loadConfig({ penguinHome: home, env: {}, ...options });
    return [provider, baseUrl, name, apiKeyEnv];
  };
  const [url, name, key] = ["https://api.deepseek.com/v1", "deepseek-chat", "PENGUIN_API_KEY"];
  for (const provider of ["openai", "anthropic", "ollama", "openai-compatible"]) {
    assert.deepEqual(await load({ provider }), [provider, undefined, undefined, key]);
  }
  // The same holds for a provider chosen by a profile, the environment or an override, and for switching back.
  assert.deepEqual(await load(undefined, { profile: "claude" }), ["anthropic", undefined, undefined, key]);
  assert.deepEqual(await load(undefined, { env: { PENGUIN_MODEL__PROVIDER: "openai" } }), ["openai", undefined, undefined, key]);
  assert.deepEqual(await load(undefined, { overrides: { model: { provider: "openai" } } }), ["openai", undefined, undefined, key]);
  assert.deepEqual(await load({ provider: "openai" }, { profile: "deepseek" }), ["deepseek", url, name, key]);
  // Configured values always stay, whichever layer they come from.
  assert.deepEqual(await load({ provider: "openai", name: "gpt-x" }), ["openai", undefined, "gpt-x", key]);
  assert.deepEqual(await load({ baseUrl: "https://gateway.test", name: "claude-x", apiKeyEnv: "GATEWAY_KEY" }, { profile: "claude" }),
    ["anthropic", "https://gateway.test", "claude-x", "GATEWAY_KEY"]);
  assert.deepEqual(await load({ provider: "openai-compatible", baseUrl: url }), ["openai-compatible", url, name, key]);
  assert.deepEqual(await load({ provider: "deepseek", name: "deepseek-reasoner" }), ["deepseek", url, "deepseek-reasoner", key]);
  assert.deepEqual(await load({ baseUrl: "http://127.0.0.1:9/v1" }), ["deepseek", "http://127.0.0.1:9/v1", name, key]);

  // The provider then resolves its own endpoint and model.
  for (const [provider, baseUrl, model] of [["openai", "https://api.openai.com/v1", "gpt-4o-mini"],
    ["anthropic", "https://api.anthropic.com", "claude-sonnet-4-5"]]) {
    await load({ provider });
    const resolved = await resolveProvider((await loadConfig({ penguinHome: home, env: {} })).model, { PENGUIN_API_KEY: "fixture" });
    assert.deepEqual([resolved.baseUrl, resolved.model], [baseUrl, model]);
  }
});

test("getConfigValue / setConfigValue dotted paths", () => {
  const config = { ...DEFAULT_CONFIG };
  assert.equal(getConfigValue(config, "model.provider"), "deepseek");
  assert.equal(getConfigValue(config, "model.missing"), undefined);
  assert.equal(getConfigValue(config, "nope.deep"), undefined);

  const updated = setConfigValue(config, "model.name", "renamed");
  assert.notEqual(updated, config); // immutable
  assert.equal(updated.model.name, "renamed");
  assert.equal(config.model.name, "deepseek-chat"); // original untouched
  assert.equal(updated.model.provider, "deepseek"); // nested preserved
});

test("saveProjectConfig persists only non-sensitive project settings atomically", async () => {
  const workspace = tmpDir();
  const config = await loadConfig({ penguinHome: tmpDir(), workspace });
  await saveProjectConfig(workspace, config);
  const file = path.join(workspace, ".penguin", "settings.json");
  const content = await fs.readFile(file, "utf8");
  const parsed = JSON.parse(content);
  assert.equal(parsed.model, undefined);
  assert.equal(parsed.permissions, undefined);
  assert.equal(parsed.sandbox, undefined);
  assert.equal(await fs.access(file + ".tmp").then(() => true, () => false), false);
});

test("saveUserConfig writes penguin.json with private permissions", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const file = await saveUserConfig(home, {
    ...DEFAULT_CONFIG,
    model: { ...DEFAULT_CONFIG.model, name: "my-model" },
  });
  const parsed = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(file, path.join(home, "penguin.json"));
  assert.equal(parsed.model.name, "my-model");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("loadConfig validates unknown provider", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, "penguin.json"),
    JSON.stringify({ model: { provider: "not-a-provider" } }),
  );
  await assert.rejects(
    loadConfig({ penguinHome: home }),
    (err) => err instanceof ConfigError && String(err).includes("unknown provider"),
  );
});

test("loadConfig validates invalid sandbox mode", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, "penguin.json"),
    JSON.stringify({ sandbox: { mode: "hyper-isolate" } }),
  );
  await assert.rejects(loadConfig({ penguinHome: home }), ConfigError);
});

test("sandbox read roots must be absolute or home-relative", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const file = path.join(home, "penguin.json");
  await fs.writeFile(file, JSON.stringify({ sandbox: { readPaths: ["relative/dir"] } }));
  await assert.rejects(loadConfig({ penguinHome: home }), /readPaths entries must be absolute/);
  await fs.writeFile(file, JSON.stringify({ sandbox: { readPaths: ["/srv/data", "~/shared"] } }));
  assert.deepEqual((await loadConfig({ penguinHome: home })).sandbox.readPaths, ["/srv/data", "~/shared"]);
});

test("MCP credentials use environment references in config, never plaintext values", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const file = path.join(home, "penguin.json");
  await fs.writeFile(file, JSON.stringify({ mcpServers: {
    remote: {
      transport: "http", url: "https://example.test/mcp", authType: "header",
      authHeaderName: "X-Project-Key", authTokenEnv: "REMOTE_MCP_TOKEN",
    },
    local: { transport: "stdio", command: "node", authEnv: "LOCAL_MCP_TOKEN" },
  } }));
  const config = await loadConfig({ penguinHome: home });
  assert.equal(config.mcpServers.remote.authTokenEnv, "REMOTE_MCP_TOKEN");
  assert.equal(config.mcpServers.local.authEnv, "LOCAL_MCP_TOKEN");

  await fs.writeFile(file, JSON.stringify({ mcpServers: {
    remote: { transport: "http", url: "https://example.test/mcp", authType: "bearer", authToken: "plain-secret" },
  } }));
  await assert.rejects(loadConfig({ penguinHome: home }), /use authTokenEnv or the encrypted desktop credential store/);
});

test("the remote cleartext MCP opt-in is a boolean on HTTP servers only", async () => {
  const config = await loadConfig({ overrides: { mcpServers: {
    lan: { transport: "http", url: "http://192.168.1.5:8080/mcp", allowCleartextHttp: true },
  } } });
  assert.equal(config.mcpServers.lan.allowCleartextHttp, true);
  for (const server of [
    { transport: "http", url: "http://192.168.1.5/mcp", allowCleartextHttp: "yes" },
    { transport: "stdio", command: "node", allowCleartextHttp: true },
  ]) {
    await assert.rejects(loadConfig({ overrides: { mcpServers: { bad: server } } }), /allowCleartextHttp/);
  }
});

test("an MCP server's tool call limit is a whole number of milliseconds within bounds", async () => {
  const load = (timeoutMs) => loadConfig({ overrides: { mcpServers: { slow: { transport: "stdio", command: "node", timeoutMs } } } });
  assert.equal((await load(600_000)).mcpServers.slow.timeoutMs, 600_000);
  for (const timeoutMs of ["600000", 0, 999, 3_600_001, 1500.5, null]) {
    await assert.rejects(load(timeoutMs), /"slow" timeoutMs must be an integer between 1000 and 3600000/);
  }
});

test("loadConfig validates negative maxTurns", async () => {
  await assert.rejects(
    loadConfig({ overrides: { maxTurns: -5 } }),
    (err) => err instanceof ConfigError,
  );
});

test("loadConfig reports malformed JSON with file path", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(home, "penguin.json"), "{ not valid json");
  await assert.rejects(
    loadConfig({ penguinHome: home }),
    (err) => err instanceof ConfigError && String(err).includes("penguin.json"),
  );
});

test("only a missing user settings file is skipped; one that cannot be read stops with its path", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const file = path.join(home, "penguin.json");
  const refused = async (reason) => {
    for (const read of [() => loadConfig({ penguinHome: home, env: {} }), () => readUserSettings(home)]) {
      await assert.rejects(read(), (error) => {
        assert.ok(error instanceof ConfigError, String(error));
        assert.ok(error.message.includes(file), error.message);
        assert.match(error.message, reason);
        assert.match(error.message, /Make the file readable or move it away/);
        return true;
      });
    }
  };
  assert.deepEqual((await loadConfig({ penguinHome: home, env: {} })).permissions, DEFAULT_CONFIG.permissions);
  assert.deepEqual(await readUserSettings(home), { version: 1 });

  await fs.mkdir(file);
  await refused(/it is a folder/);
  await fs.rmdir(file);

  if (process.platform === "win32") return;
  await fs.symlink(path.join(home, "gone.json"), file);
  await refused(/links to a file that does not exist/);
  await fs.rm(file);

  // Root reads every file, so the permission case only exists for other users.
  if (process.getuid() === 0) return;
  await fs.writeFile(file, JSON.stringify({ version: 1, permissions: { rules: [{ tool: "bash", pattern: "^git push", action: "deny" }] } }));
  await fs.chmod(file, 0o000);
  await refused(/permission denied/);
  await fs.chmod(file, 0o600);
  assert.equal((await loadConfig({ penguinHome: home, env: {} })).permissions.rules.length, 1);
});

test("loadConfig does not store secret values (apiKeyEnv only)", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, "penguin.json"),
    JSON.stringify({ model: { apiKeyEnv: "PENGUIN_API_KEY", secretKey: "sk-actual-secret" } }),
  );
  await assert.rejects(
    loadConfig({ penguinHome: home }),
    (err) => err instanceof ConfigError && /secret value/.test(String(err)),
  );
});

test("loadConfig applies PENGUIN_ env overrides", async () => {
  const home = tmpDir();
  const prev = process.env.PENGUIN_MODEL__NAME;
  process.env.PENGUIN_MODEL__NAME = "env-model";
  try {
    const config = await loadConfig({ penguinHome: home });
    assert.equal(config.model.name, "env-model");
  } finally {
    if (prev === undefined) delete process.env.PENGUIN_MODEL__NAME;
    else process.env.PENGUIN_MODEL__NAME = prev;
  }
});

test("config paths reject prototype-pollution keys", () => {
  const malicious = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(() => deepMerge({}, malicious), /Unsafe configuration key/);
  assert.equal({}.polluted, undefined);
  assert.equal(getConfigValue(DEFAULT_CONFIG, "__proto__.polluted"), undefined);
  assert.throws(
    () => setConfigValue(DEFAULT_CONFIG, "constructor.prototype.polluted", true),
    /Unsafe configuration key/,
  );
  assert.equal({}.polluted, undefined);
});

test("project runtime configuration rejects symlinked settings", async () => {
  const workspace = tmpDir();
  const penguinHome = tmpDir();
  await fs.mkdir(penguinHome);
  const target = path.join(penguinHome, "private-settings.json");
  await fs.writeFile(target, JSON.stringify({ projectContext: { instructions: "private project instructions" } }));
  await fs.mkdir(path.join(workspace, ".penguin"), { recursive: true });
  await fs.symlink(target, path.join(workspace, ".penguin", "settings.json"));
  await assert.rejects(loadConfig({ workspace, penguinHome }), /symlink/i);
});

test("stored offline provider entries are retired without losing real routes or model behavior", async () => {
  const home = tmpDir();
  await saveUserConfig(home, {
    version: 1,
    model: {
      provider: "mock", name: "mock", baseUrl: "https://obsolete.test",
      apiKeyEnv: "OBSOLETE_KEY", temperature: 0.1,
      fallbacks: [{ provider: "mock", name: "mock" }, { provider: "anthropic", name: "valid" }],
    },
    profiles: {
      local: { model: { provider: "mock", name: "mock" }, ui: { verbose: true } },
      "code-penguin-connect-0123456789abcdef0123": { model: { provider: "mock", name: "mock" } },
    },
  });
  const config = await loadConfig({ penguinHome: home, profile: "local", env: {} });
  assert.equal(config.model.provider, DEFAULT_CONFIG.model.provider);
  assert.equal(config.model.baseUrl, DEFAULT_CONFIG.model.baseUrl);
  assert.equal(config.model.name, DEFAULT_CONFIG.model.name);
  assert.equal(config.model.apiKeyEnv, DEFAULT_CONFIG.model.apiKeyEnv);
  assert.equal(config.model.temperature, 0.1);
  assert.deepEqual(config.model.fallbacks, [{ provider: "anthropic", name: "valid" }]);
  assert.equal(config.ui.verbose, true);
  assert.deepEqual(Object.keys(config.profiles), ["local"]);
});

test("model.maxTokens accepts 1..1,000,000 for the model and its fallbacks", async () => {
  const home = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const file = path.join(home, "penguin.json");
  for (const maxTokens of [0, -5, 1.5, 1_000_001, "4096"]) {
    await fs.writeFile(file, JSON.stringify({ model: { maxTokens } }));
    await assert.rejects(loadConfig({ penguinHome: home }), /"model.maxTokens" must be an integer between 1 and 1000000/);
  }
  await fs.writeFile(file, JSON.stringify({ model: { provider: "ollama", maxTokens: 8192,
    fallbacks: [{ provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", maxTokens: 1_000_000 }] } }));
  const config = await loadConfig({ penguinHome: home });
  assert.equal(config.model.maxTokens, 8192);
  assert.equal(config.model.fallbacks[0].maxTokens, 1_000_000);
  await fs.writeFile(file, JSON.stringify({ model: { fallbacks: [{ provider: "ollama", maxTokens: 0 }] } }));
  await assert.rejects(loadConfig({ penguinHome: home }), /maxTokens/);
});

test("untrusted project config cannot set model.maxTokens and reports it as ignored", async () => {
  const home = tmpDir();
  const workspace = tmpDir("penguin-untrusted-max-");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(path.join(workspace, ".penguin"), { recursive: true });
  const projectConfig = { model: { maxTokens: 99999, timeoutMs: 5000 } };
  await fs.writeFile(path.join(workspace, ".penguin", "settings.json"), JSON.stringify(projectConfig));
  assert.deepEqual(untrustedProjectSettings(projectConfig), ["model.maxTokens", "model.timeoutMs"]);
  const untrusted = await loadConfig({ penguinHome: home, workspace, trustProject: false });
  assert.equal(untrusted.model.maxTokens, undefined);
  const trusted = await loadConfig({ penguinHome: home, workspace, trustProject: true });
  assert.equal(trusted.model.maxTokens, 99999);
});

test("normalizeTrustFolder validates existing folders and refuses root, home and files", async () => {
  const home = tmpDir();
  const parent = tmpDir();
  await fs.mkdir(home, { recursive: true });
  const folder = path.join(parent, "project");
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, "note.txt");
  await fs.writeFile(file, "hello");
  const root = path.parse(process.cwd()).root;

  assert.equal(await normalizeTrustFolder(folder), await fs.realpath(folder));
  // A folder inside the OS temp directory is fine; its root is not.
  const insideTemp = tmpDir("penguin-config-inside-temp-");
  await fs.mkdir(insideTemp, { recursive: true });
  assert.equal(await normalizeTrustFolder(insideTemp), await fs.realpath(insideTemp));
  const tempRoot = os.tmpdir();
  const realTempRoot = await fs.realpath(tempRoot).catch(() => tempRoot);
  const homeParent = path.dirname(os.homedir());
  for (const input of [
    undefined, null, 42, "", "relative/folder", `${folder}${path.sep}..${path.sep}project`,
    `${folder}\0suffix`, path.join(parent, "missing"), file, root, os.homedir(), homeParent, tempRoot, realTempRoot,
  ]) {
    await assert.rejects(normalizeTrustFolder(input, true), (error) => {
      assert.equal(error.name, "ConfigError");
      assert.equal(error.path, "trust");
      return true;
    }, JSON.stringify(input));
  }
  const missing = path.join(parent, "missing");
  assert.equal(await normalizeTrustFolder(missing, false), path.resolve(missing));
  await assert.rejects(normalizeTrustFolder("relative", false), { name: "ConfigError", path: "trust" });
  await assert.rejects(normalizeTrustFolder(`${parent}${path.sep}..${path.sep}${path.basename(parent)}`, false), { name: "ConfigError", path: "trust" });
  assert.equal(TRUST_LIMITS.folders > 0 && TRUST_LIMITS.pathLength > 0, true);
});

test("project trust persists owner-only, matches folders and parents, and treats damage as untrusted", async () => {
  const home = tmpDir();
  const parent = tmpDir();
  const folder = path.join(parent, "project");
  const nested = path.join(folder, "src", "nested");
  const sibling = path.join(parent, "other");
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(sibling, { recursive: true });
  const realFolder = await fs.realpath(folder);
  const before = await projectTrust(home, folder, { env: {} });
  assert.deepEqual(before, {
    workspace: realFolder, trusted: false, source: null, folder: null, trustedAt: null, environment: false, canRevoke: false,
  });
  assert.deepEqual(await readTrustedProjects(home), []);

  const stamp = new Date("2026-01-02T03:04:05Z");
  const saved = await setProjectTrust(home, folder, true, () => stamp);
  assert.deepEqual(saved, [{ path: realFolder, trustedAt: stamp.toISOString() }]);
  const file = path.join(home, TRUSTED_PROJECTS_FILE_NAME);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), {
    version: 1, folders: [{ path: realFolder, trustedAt: stamp.toISOString() }],
  });
  // Re-saving the same folder does not duplicate it.
  const again = await setProjectTrust(home, folder, true, () => new Date("2026-02-01T00:00:00Z"));
  assert.equal(again.length, 1);
  assert.equal(again[0].path, realFolder);

  assert.deepEqual(await projectTrust(home, folder, { env: {} }), {
    workspace: realFolder, trusted: true, source: "folder", folder: realFolder, trustedAt: again[0].trustedAt, environment: false, canRevoke: true,
  });
  const nestedReal = await fs.realpath(nested);
  assert.deepEqual(await projectTrust(home, nested, { env: {} }), {
    workspace: nestedReal, trusted: true, source: "parent", folder: realFolder, trustedAt: again[0].trustedAt, environment: false, canRevoke: true,
  });
  const siblingReal = await fs.realpath(sibling);
  assert.equal((await projectTrust(home, sibling, { env: {} })).trusted, false);

  // Environment or launcher trust covers every workspace and cannot be revoked from the app.
  for (const value of ["1", "true", "YES"]) {
    assert.equal(trustFromEnvironment({ PENGUIN_TRUST_PROJECT: value }), true);
    const state = await projectTrust(home, sibling, { env: { PENGUIN_TRUST_PROJECT: value } });
    assert.equal(state.trusted, true);
    assert.equal(state.source, "environment");
    assert.equal(state.environment, true);
    assert.equal(state.canRevoke, false);
  }
  for (const value of [undefined, "", "0", "no"]) assert.equal(trustFromEnvironment({ PENGUIN_TRUST_PROJECT: value }), false);
  const forced = await projectTrust(home, sibling, { forced: true });
  assert.equal(forced.trusted, true);
  assert.equal(forced.source, "environment");
  assert.equal(forced.environment, true);
  assert.equal(forced.canRevoke, false);

  // Revoking removes the folder; a damaged list trusts nothing.
  assert.deepEqual(await setProjectTrust(home, folder, false), []);
  assert.equal((await projectTrust(home, folder, { env: {} })).trusted, false);
  await fs.writeFile(file, "{ not json");
  assert.deepEqual(await readTrustedProjects(home), []);
  await fs.writeFile(file, JSON.stringify({ version: 1, folders: [
    { path: "relative/path" }, { path: `${folder}${path.sep}..${path.sep}project` }, { path: realFolder },
  ] }));
  assert.deepEqual((await readTrustedProjects(home)).map(({ path }) => path), [realFolder]);
  await fs.writeFile(file, JSON.stringify({ version: 1, folders: "not-an-array" }));
  assert.deepEqual(await readTrustedProjects(home), []);
});
