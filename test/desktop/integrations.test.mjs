import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import {
  INTEGRATION_ITEM_LIMIT, INTEGRATION_KINDS, INTEGRATION_STATUSES, REASON_LABELS, STATUS_LABELS,
  integrationStatus, integrationsModel,
} from "../../src/desktop/integrations.ts";
import {
  acpCapabilities, capabilityInventory, claudeCapabilities, codexCapabilities, nativeCapabilities, resolveCapabilities,
} from "../../src/runtime/capabilities.ts";
import { ONBOARDING_STEPS } from "../../src/desktop/ui-state.ts";

const reason = (entry, setup) => integrationStatus(entry, setup);

test("integration statuses map only existing inventory states and labels cover every reason", () => {
  assert.deepEqual([...INTEGRATION_STATUSES],
    ["active", "off", "opt-in", "needs-trust", "permission-required", "unavailable", "needs-setup", "vendor-managed"]);
  assert.deepEqual([...INTEGRATION_KINDS], ["mcp", "skills", "hooks", "plugins"]);
  assert.deepEqual(Object.keys(STATUS_LABELS).sort(), [...INTEGRATION_STATUSES].sort());
  for (const label of Object.values(STATUS_LABELS)) assert.ok(typeof label === "string" && label.length > 0);
  for (const key of [
    "user", "disabled", "opt-in", "untrusted", "missing-permission", "incompatible", "conflict",
    "dependency", "runtime", "vendor", "oauth-disconnected", "oauth-expired",
    "credential-store-unavailable", "credentials-missing",
  ]) {
    assert.ok(typeof REASON_LABELS[key] === "string" && REASON_LABELS[key].length > 0, key);
  }

  const expected = [
    [{ state: "active" }, undefined, { status: "active" }],
    [{ state: "active" }, "credentials-missing", { status: "needs-setup", reason: "credentials-missing" }],
    [{ state: "active" }, "oauth-disconnected", { status: "needs-setup", reason: "oauth-disconnected" }],
    [{ state: "disabled", reason: "user" }, undefined, { status: "off", reason: "user" }],
    [{ state: "disabled", reason: "disabled" }, undefined, { status: "off", reason: "disabled" }],
    [{ state: "disabled", reason: "opt-in" }, undefined, { status: "opt-in", reason: "opt-in" }],
    [{ state: "disabled", reason: "untrusted" }, undefined, { status: "needs-trust", reason: "untrusted" }],
    [{ state: "disabled", reason: "missing-permission" }, undefined, { status: "permission-required", reason: "missing-permission" }],
    [{ state: "disabled", reason: "incompatible" }, undefined, { status: "unavailable", reason: "incompatible" }],
    [{ state: "disabled", reason: "conflict" }, undefined, { status: "unavailable", reason: "conflict" }],
    [{ state: "disabled", reason: "dependency" }, undefined, { status: "unavailable", reason: "dependency" }],
    [{ state: "unsupported", reason: "runtime" }, undefined, { status: "unavailable", reason: "runtime" }],
    [{ state: "vendor-managed", reason: "vendor" }, undefined, { status: "vendor-managed", reason: "vendor" }],
    [{ state: "disabled" }, undefined, { status: "off" }],
    [{ state: "disabled", reason: "user" }, "credentials-missing", { status: "off", reason: "user" }],
  ];
  for (const [entry, setup, result] of expected) {
    const actual = reason(entry, setup);
    assert.deepEqual(actual, result, JSON.stringify({ entry, setup }));
    assert.ok(INTEGRATION_STATUSES.includes(actual.status));
    if (actual.reason) {
      assert.ok(Object.hasOwn(REASON_LABELS, actual.reason));
      assert.equal(typeof REASON_LABELS[actual.reason], "string");
    }
  }
});

test("integrationsModel groups real inventory resolutions per runtime with counts, limits and no secrets", () => {
  const skill = { id: "guide", name: "Guide", description: "Fixture", instructions: "SECRET-INSTRUCTIONS" };
  const config = {
    skills: [skill, { id: "off-skill", name: "Off skill", description: "Off", instructions: "x", enabled: false }],
    hooks: [{ event: "pre_tool", command: "secret-hook-command", matcher: "Write" }],
    mcpServers: {
      docs: { transport: "http", url: "https://docs.example/mcp" },
      auth: { transport: "http", url: "https://auth.example/mcp", authType: "bearer" },
      offmcp: { transport: "http", url: "https://off.example/mcp", disabled: true },
    },
  };
  const discovered = [{ ...skill, id: "external", name: "External", trusted: false, sourcePath: "/external" }];
  const plugin = { id: "p", name: "Plugin P", version: "1.0.0", permissions: ["commands.register"],
    grantedPermissions: ["commands.register"], commands: [{ name: "go", skillId: "guide" }], compatible: true, enabled: true };
  const entries = capabilityInventory(config, discovered, [
    plugin,
    { ...plugin, id: "q", name: "Plugin Q", grantedPermissions: [] },
  ]);
  const resolved = [
    { runtime: "penguin", entries: resolveCapabilities(entries, nativeCapabilities) },
    { runtime: "codex", entries: resolveCapabilities(entries, codexCapabilities) },
    { runtime: "claude", entries: resolveCapabilities(entries, claudeCapabilities) },
    { runtime: "antigravity", entries: resolveCapabilities(entries, acpCapabilities) },
  ];
  const model = integrationsModel("penguin", resolved, new Map([["auth", "credentials-missing"]]));
  assert.equal(model.defaultRuntime, "penguin");
  assert.deepEqual(model.statuses, INTEGRATION_STATUSES);
  assert.deepEqual(model.statusLabels, STATUS_LABELS);
  assert.deepEqual(model.reasonLabels, REASON_LABELS);
  assert.deepEqual(Object.keys(model).sort(),
    ["defaultRuntime", "hooks", "mcp", "plugins", "reasonLabels", "skills", "statusLabels", "statuses"]);
  for (const kind of INTEGRATION_KINDS) {
    const group = model[kind];
    assert.deepEqual(Object.keys(group).sort(), ["byRuntime", "counts", "items", "total", "truncated"]);
    assert.deepEqual(Object.keys(group.counts).sort(), [...INTEGRATION_STATUSES].sort());
    assert.deepEqual(Object.keys(group.byRuntime).sort(), ["antigravity", "claude", "codex", "penguin"]);
    for (const runtime of ["penguin", "codex", "claude", "antigravity"]) {
      assert.deepEqual(Object.keys(group.byRuntime[runtime]).sort(), [...INTEGRATION_STATUSES].sort());
      assert.equal(Object.values(group.byRuntime[runtime]).reduce((sum, count) => sum + count, 0), group.total, `${kind}/${runtime}`);
    }
    assert.equal(Object.values(group.counts).reduce((sum, count) => sum + count, 0), group.total, kind);
    assert.equal(group.items.length, group.total, kind);
    assert.equal(group.truncated, false, kind);
  }
  const count = (kind, runtime, status) => model[kind].byRuntime[runtime][status];
  assert.deepEqual(model.skills.counts, {
    active: 1, off: 1, "opt-in": 0, "needs-trust": 1, "permission-required": 0, unavailable: 0, "needs-setup": 0, "vendor-managed": 0,
  });
  assert.deepEqual([count("skills", "codex", "opt-in"), count("skills", "codex", "off"), count("skills", "codex", "vendor-managed")],
    [1, 1, 1]);
  assert.deepEqual([count("skills", "antigravity", "unavailable")], [3]);
  assert.deepEqual(model.mcp.counts, {
    active: 1, off: 1, "opt-in": 0, "needs-trust": 0, "permission-required": 0, unavailable: 0, "needs-setup": 1, "vendor-managed": 0,
  });
  assert.deepEqual(model.hooks.counts, {
    active: 1, off: 0, "opt-in": 0, "needs-trust": 0, "permission-required": 0, unavailable: 0, "needs-setup": 0, "vendor-managed": 0,
  });
  assert.deepEqual(model.plugins.counts, {
    active: 1, off: 0, "opt-in": 0, "needs-trust": 0, "permission-required": 1, unavailable: 0, "needs-setup": 0, "vendor-managed": 0,
  });
  assert.deepEqual([count("hooks", "codex", "vendor-managed"), count("plugins", "codex", "vendor-managed")], [1, 2]);

  const items = (kind) => Object.fromEntries(model[kind].items.map((item) => [item.id, item]));
  const skills = items("skills");
  assert.deepEqual(skills["skill:guide"], {
    id: "skill:guide", name: "Guide", status: "active", runtime: "penguin", toggleable: true,
    runtimes: {
      penguin: { status: "active" }, codex: { status: "opt-in", reason: "opt-in" },
      claude: { status: "opt-in", reason: "opt-in" }, antigravity: { status: "unavailable", reason: "runtime" },
    },
  });
  assert.deepEqual([skills["skill:off-skill"].status, skills["skill:off-skill"].reason, skills["skill:off-skill"].reasonLabel],
    ["off", "disabled", REASON_LABELS.disabled]);
  assert.deepEqual([skills["skill:external"].status, skills["skill:external"].reason, skills["skill:external"].reasonLabel],
    ["needs-trust", "untrusted", REASON_LABELS.untrusted]);

  const mcp = items("mcp");
  assert.deepEqual(mcp["mcp:docs"], {
    id: "mcp:docs", name: "docs", status: "active", runtime: "penguin", toggleable: true,
    runtimes: {
      penguin: { status: "active" }, codex: { status: "vendor-managed", reason: "vendor" },
      claude: { status: "vendor-managed", reason: "vendor" }, antigravity: { status: "unavailable", reason: "runtime" },
    },
  });
  assert.deepEqual([mcp["mcp:auth"].status, mcp["mcp:auth"].reason, mcp["mcp:auth"].reasonLabel],
    ["needs-setup", "credentials-missing", REASON_LABELS["credentials-missing"]]);
  assert.deepEqual([mcp["mcp:offmcp"].status, mcp["mcp:offmcp"].reason], ["off", "disabled"]);
  assert.deepEqual(mcp["mcp:docs"].runtimes.antigravity, { status: "unavailable", reason: "runtime" });

  const hooks = items("hooks");
  const hook = Object.values(hooks)[0];
  assert.equal(hook.name, "pre_tool");
  assert.equal(hook.status, "active");
  assert.equal("command" in hook, false);
  assert.equal("matcher" in hook, false);

  const plugins = items("plugins");
  assert.deepEqual([plugins["plugin:p"].status, plugins["plugin:q"].status, plugins["plugin:q"].reason],
    ["active", "permission-required", "missing-permission"]);
  assert.equal(plugins["plugin:q"].reasonLabel, REASON_LABELS["missing-permission"]);

  for (const kind of INTEGRATION_KINDS) {
    for (const item of model[kind].items) {
      assert.equal(item.runtime, "penguin");
      assert.ok(INTEGRATION_STATUSES.includes(item.status));
      assert.ok(Object.hasOwn(item.runtimes, "penguin"));
      for (const [runtime, result] of Object.entries(item.runtimes)) {
        assert.ok(INTEGRATION_STATUSES.includes(result.status), `${item.id}/${runtime}`);
        if (result.reason) assert.ok(Object.hasOwn(REASON_LABELS, result.reason), `${item.id}/${runtime}`);
      }
      if (item.reason) {
        assert.ok(Object.hasOwn(REASON_LABELS, item.reason));
        assert.equal(item.reasonLabel, REASON_LABELS[item.reason]);
      }
    }
  }
  const serialized = JSON.stringify(model);
  for (const secret of ["secret-hook-command", "SECRET-INSTRUCTIONS", "grantedPermissions", "requires"]) {
    assert.ok(!serialized.includes(secret), secret);
  }

  // Per-group truncation counts every match while listing at most `limit`.
  const truncated = integrationsModel("penguin", [resolved[0]], new Map(), 1);
  assert.deepEqual([truncated.skills.items.length, truncated.skills.total, truncated.skills.truncated], [1, 3, true]);
  assert.deepEqual(truncated.skills.counts, model.skills.counts);
  assert.deepEqual([truncated.mcp.items.length, truncated.mcp.total, truncated.mcp.truncated], [1, 3, true]);
  assert.deepEqual([truncated.hooks.items.length, truncated.hooks.total, truncated.hooks.truncated], [1, 1, false]);
  assert.deepEqual([truncated.plugins.items.length, truncated.plugins.total, truncated.plugins.truncated], [1, 2, true]);

  // The default item limit is 200; extra entries are counted and flagged as truncated.
  const manyEntries = Array.from({ length: INTEGRATION_ITEM_LIMIT + 1 }, (_, index) => ({
    id: `skill:s${index}`, type: "skill", name: `s${index}`, state: "active", toggleable: true,
  }));
  const many = integrationsModel("penguin", [{ runtime: "penguin", entries: manyEntries }]);
  assert.equal(many.skills.items.length, INTEGRATION_ITEM_LIMIT);
  assert.equal(many.skills.total, INTEGRATION_ITEM_LIMIT + 1);
  assert.equal(many.skills.truncated, true);
  assert.equal(many.skills.counts.active, INTEGRATION_ITEM_LIMIT + 1);
  assert.equal(many.mcp.items.length, 0);
  assert.equal(many.mcp.truncated, false);

  // A missing default runtime falls back to the first supplied runtime.
  const fallback = integrationsModel("missing", [{ runtime: "codex", entries: [] }]);
  assert.equal(fallback.defaultRuntime, "codex");
  assert.deepEqual(Object.keys(fallback.mcp.byRuntime), ["codex"]);
  assert.equal(Object.values(fallback.mcp.counts).reduce((sum, value) => sum + value, 0), 0);
  assert.equal(fallback.mcp.items.length, 0);
});

const HTTP_CONFIG = {
  version: 1,
  model: { provider: "openai-compatible", name: "fixture-model" },
  skills: [
    { id: "guide", name: "Guide", description: "Guides", instructions: "SECRET-SKILL-TEXT" },
    { id: "disabled-skill", name: "Disabled Skill", description: "Off", instructions: "x", enabled: false },
  ],
  hooks: [{ event: "pre_tool", command: "secret-hook-command", matcher: "Write", timeoutMs: 1000 }],
  mcpServers: {
    docs: { transport: "http", url: "https://docs.example/mcp" },
    auth: { transport: "http", url: "https://auth.example/mcp", authType: "bearer" },
    "oauth-off": { transport: "http", url: "https://oauth-off.example/mcp", oauth: {} },
    "oauth-expired": { transport: "http", url: "https://oauth-expired.example/mcp", oauth: {} },
    "oauth-refresh": { transport: "http", url: "https://oauth-refresh.example/mcp", oauth: {} },
    "oauth-broken": { transport: "http", url: "https://oauth-broken.example/mcp", oauth: {} },
    off: { transport: "http", url: "https://off.example/mcp", disabled: true },
  },
};

async function httpFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-integrations-api-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const user = join(root, "user");
  await Promise.all([
    mkdir(home), mkdir(workspace), mkdir(user),
    mkdir(join(home, "plugins", "active-plugin"), { recursive: true }),
    mkdir(join(home, "plugins", "off-plugin"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(home, "penguin.json"), JSON.stringify(HTTP_CONFIG)),
    writeFile(join(home, "plugins", "active-plugin", "penguin-plugin.json"),
      JSON.stringify({ manifestVersion: 1, id: "active-plugin", name: "Active Plugin", version: "1.0.0", permissions: [], contributes: [] })),
    writeFile(join(home, "plugins", "off-plugin", "penguin-plugin.json"),
      JSON.stringify({ manifestVersion: 1, id: "off-plugin", name: "Off Plugin", version: "1.0.0", permissions: [], contributes: [] })),
    writeFile(join(home, "plugins", "registry.json"), JSON.stringify({
      version: 1,
      plugins: [
        { id: "active-plugin", installedAt: new Date().toISOString(), enabled: true, grantedPermissions: [] },
        { id: "off-plugin", installedAt: new Date().toISOString(), enabled: false, grantedPermissions: [] },
      ],
    })),
  ]);
  const previous = {
    PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME,
  };
  process.env.PENGUIN_HOME = home;
  process.env.HOME = user;
  delete process.env.CODEX_HOME;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const stored = new Map([
    ["oauth-expired", {
      accessToken: "old", expiresAt: Date.now() - 60_000,
      tokenEndpoint: "https://oauth-expired.example/token", clientId: "c", resource: "https://oauth-expired.example/mcp",
    }],
    ["oauth-refresh", {
      accessToken: "old", refreshToken: "refresh", expiresAt: Date.now() - 60_000,
      tokenEndpoint: "https://oauth-refresh.example/token", clientId: "c", resource: "https://oauth-refresh.example/mcp",
    }],
  ]);
  const preferences = {
    get: () => ({ mcpScopes: { docs: "global" } }),
    save: async () => {},
    key: async () => undefined,
    keyStorage: () => true,
    mcpAuthToken: async () => undefined,
    mcpOAuth: async (name) => {
      if (name === "oauth-broken") throw new Error("keyring unavailable");
      return stored.get(name);
    },
  };
  const { url, server } = await startDesktop({ cwd: workspace, preferences });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  async function request(path, method = "GET", body, expected = 200) {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  }
  return {
    home, workspace,
    get: (path, expected = 200) => request(path, "GET", undefined, expected),
    put: (path, body, expected = 200) => request(path, "PUT", body, expected),
    patch: (path, body, expected = 200) => request(path, "PATCH", body, expected),
  };
}

test("bootstrap.integrations reports shared statuses and setup states without hook commands", { timeout: 30_000 }, async (t) => {
  const { get } = await httpFixture(t);
  const boot = await get("/api/bootstrap");
  const integrations = boot.integrations;
  assert.equal(integrations.defaultRuntime, "penguin");
  assert.deepEqual(integrations.statuses, INTEGRATION_STATUSES);
  assert.deepEqual(integrations.statusLabels, STATUS_LABELS);
  assert.deepEqual(integrations.reasonLabels, REASON_LABELS);
  assert.deepEqual(Object.keys(integrations).sort(),
    ["defaultRuntime", "hooks", "mcp", "plugins", "reasonLabels", "skills", "statusLabels", "statuses"]);
  const runtimeIds = ["penguin", "codex", "antigravity", "opencode", "claude", "muse"];

  const validateGroup = (kind) => {
    const group = integrations[kind];
    assert.deepEqual(Object.keys(group).sort(), ["byRuntime", "counts", "items", "total", "truncated"], kind);
    assert.deepEqual(Object.keys(group.byRuntime).sort(), [...runtimeIds].sort(), kind);
    assert.deepEqual(Object.keys(group.counts).sort(), [...INTEGRATION_STATUSES].sort(), kind);
    assert.equal(Object.values(group.counts).reduce((sum, count) => sum + count, 0), group.total, kind);
    for (const runtime of runtimeIds) {
      assert.deepEqual(Object.keys(group.byRuntime[runtime]).sort(), [...INTEGRATION_STATUSES].sort(), `${kind}/${runtime}`);
      assert.equal(Object.values(group.byRuntime[runtime]).reduce((sum, count) => sum + count, 0), group.total, `${kind}/${runtime}`);
    }
    assert.ok(group.items.length <= group.total);
    assert.equal(group.truncated, group.total > group.items.length);
    for (const item of group.items) {
      assert.equal(typeof item.id, "string");
      assert.equal(typeof item.name, "string");
      assert.ok(INTEGRATION_STATUSES.includes(item.status), item.id);
      assert.equal(item.runtime, "penguin");
      assert.equal(typeof item.toggleable, "boolean");
      assert.deepEqual(Object.keys(item.runtimes).sort(), [...runtimeIds].sort(), item.id);
      for (const result of Object.values(item.runtimes)) {
        assert.ok(INTEGRATION_STATUSES.includes(result.status));
        if (result.reason) assert.ok(Object.hasOwn(REASON_LABELS, result.reason));
      }
      if (item.reason) {
        assert.ok(Object.hasOwn(REASON_LABELS, item.reason), item.id);
        assert.equal(item.reasonLabel, REASON_LABELS[item.reason]);
      } else {
        assert.equal("reasonLabel" in item, false, item.id);
      }
      for (const forbidden of ["command", "matcher", "instructions", "permissions", "authToken"]) {
        assert.equal(forbidden in item, false, `${item.id}:${forbidden}`);
      }
    }
    return group;
  };

  const mcp = validateGroup("mcp");
  const mcpItems = Object.fromEntries(mcp.items.map((item) => [item.id, item]));
  assert.deepEqual(Object.keys(mcpItems).sort(), [
    "mcp:auth", "mcp:docs", "mcp:oauth-broken", "mcp:oauth-expired", "mcp:oauth-off", "mcp:oauth-refresh", "mcp:off",
  ]);
  const expectedMCP = {
    "mcp:docs": ["opt-in", "opt-in"],
    "mcp:auth": ["needs-setup", "credentials-missing"],
    "mcp:oauth-off": ["needs-setup", "oauth-disconnected"],
    "mcp:oauth-expired": ["needs-setup", "oauth-expired"],
    "mcp:oauth-refresh": ["active", undefined],
    "mcp:oauth-broken": ["needs-setup", "credential-store-unavailable"],
    "mcp:off": ["off", "disabled"],
  };
  for (const [id, [status, expectedReason]] of Object.entries(expectedMCP)) {
    assert.equal(mcpItems[id].status, status, id);
    assert.equal(mcpItems[id].reason, expectedReason, id);
    if (expectedReason) assert.equal(mcpItems[id].reasonLabel, REASON_LABELS[expectedReason], id);
  }
  assert.equal(mcp.total, 7);
  assert.deepEqual(mcp.counts, {
    active: 1, off: 1, "opt-in": 1, "needs-trust": 0, "permission-required": 0,
    unavailable: 0, "needs-setup": 4, "vendor-managed": 0,
  });
  assert.equal(mcp.byRuntime.penguin["needs-setup"], 4);
  assert.equal(mcp.byRuntime.codex["vendor-managed"], 7);
  assert.equal(boot.mcp.find(({ name }) => name === "oauth-broken").oauthStatus, "unavailable");
  assert.equal(boot.mcp.find(({ name }) => name === "oauth-refresh").oauthStatus, "expired");

  const skills = validateGroup("skills");
  assert.deepEqual(skills.items.map(({ id, status, reason }) => [id, status, reason]).sort(), [
    ["skill:disabled-skill", "off", "disabled"],
    ["skill:guide", "active", undefined],
  ]);
  assert.equal(skills.counts.active, 1);
  assert.equal(skills.counts.off, 1);

  const hooks = validateGroup("hooks");
  assert.equal(hooks.total, 1);
  assert.equal(hooks.items.length, 1);
  assert.equal(hooks.items[0].name, "pre_tool");
  assert.equal(hooks.items[0].status, "active");
  assert.ok(hooks.items[0].id.startsWith("hook:"));
  assert.equal(hooks.counts.active, 1);

  const plugins = validateGroup("plugins");
  assert.deepEqual(plugins.items.map(({ id, name, status, reason }) => [id, name, status, reason]).sort(), [
    ["plugin:active-plugin", "Active Plugin", "active", undefined],
    ["plugin:off-plugin", "Off Plugin", "off", "disabled"],
  ]);
  assert.equal(plugins.counts.active, 1);
  assert.equal(plugins.counts.off, 1);

  // Hook commands and skill bodies never appear in the status model.
  const serialized = JSON.stringify(integrations);
  assert.ok(!serialized.includes("secret-hook-command"));
  assert.ok(!serialized.includes("SECRET-SKILL-TEXT"));
  assert.ok(!serialized.includes("Write"));
  for (const item of [...mcp.items, ...skills.items, ...hooks.items, ...plugins.items]) {
    assert.ok(Object.hasOwn(STATUS_LABELS, item.status));
  }
});

test("bootstrap exposes viewState and onboarding alongside the integration model", { timeout: 30_000 }, async (t) => {
  const { get, put, patch } = await httpFixture(t);
  const boot = await get("/api/bootstrap");
  assert.equal(boot.integrations.defaultRuntime, "penguin");
  assert.equal(boot.viewState.projectId, boot.projectId);
  assert.deepEqual({
    view: boot.viewState.view, chatId: boot.viewState.chatId, settingsSection: boot.viewState.settingsSection,
    workbenchTab: boot.viewState.workbenchTab, filePath: boot.viewState.filePath, updatedAt: boot.viewState.updatedAt,
  }, { view: null, chatId: null, settingsSection: null, workbenchTab: null, filePath: null, updatedAt: null });
  assert.deepEqual(boot.onboarding, { completedSteps: [], dismissed: false, steps: [...ONBOARDING_STEPS] });

  const saved = await put("/api/view-state", { projectId: boot.projectId, view: "chat", chatId: "chat-1" });
  const onboarded = await patch("/api/onboarding", { addSteps: ["project"], dismissed: true });
  const updated = await get("/api/bootstrap");
  assert.deepEqual(updated.viewState, saved);
  assert.deepEqual(updated.onboarding, onboarded);
  assert.deepEqual(updated.onboarding.steps, [...ONBOARDING_STEPS]);
});
