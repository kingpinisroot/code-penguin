import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  MCP_PREFERENCES_VERSION, desktopMcpServers, grantMcpServers, mcpServerScope, migrateMcpPreferences, storedMcpOAuth,
} from "../../src/desktop/mcp-preferences.ts";
import { CapabilityStore, capabilityInventory, nativeCapabilities, acpCapabilities, resolveCapabilities } from "../../src/runtime/capabilities.ts";

const W1 = "/work/one";
const W2 = "/work/two";
const W3 = "/work/three";

/** Encrypted blobs as Electron stores them; the migration must move them unchanged. */
function legacyStore() {
  return {
    mcp: {
      [W1]: {
        docs: { transport: "http", url: "https://docs.example/mcp", disabled: false, authType: "bearer", authToken: "ENC-DOCS-1" },
        local: { transport: "stdio", command: "node", args: ["server.js"], cwd: W1, disabled: false },
        search: { transport: "http", url: "https://search.example/a", disabled: false },
      },
      [W2]: {
        docs: { transport: "http", url: "https://docs.example/mcp", disabled: true, authType: "bearer", authToken: "ENC-DOCS-2" },
        search: { transport: "http", url: "https://search.example/b", disabled: false },
        pinned: { transport: "stdio", command: "tool", args: [], cwd: "/elsewhere", disabled: false },
      },
    },
    mcpOAuth: {
      [W1]: { docs: { encrypted: "ENC-OAUTH-DOCS", tokenEndpoint: "https://docs.example/token", clientId: "c1", resource: "https://docs.example/mcp" } },
      [W2]: { search: { encrypted: "ENC-OAUTH-SEARCH-B", tokenEndpoint: "https://search.example/token", clientId: "c2", resource: "https://search.example/b" } },
    },
  };
}

test("migration moves workspace servers to the user profile and keeps conflicts bound", () => {
  const prefs = legacyStore();
  const before = JSON.stringify(prefs);
  const result = migrateMcpPreferences(prefs);
  assert.equal(result.changed, true);
  assert.deepEqual(prefs.mcpMigration, { version: MCP_PREFERENCES_VERSION });

  // Identical definitions merged; the auto-filled cwd dropped; a custom cwd kept.
  assert.deepEqual(Object.keys(prefs.mcpServers).sort(), ["docs", "local", "pinned", "search"]);
  assert.equal(prefs.mcpServers.docs.authToken, "ENC-DOCS-1");
  assert.equal(prefs.mcpServers.docs.disabled, undefined);
  assert.equal(prefs.mcpServers.local.cwd, undefined);
  assert.equal(prefs.mcpServers.pinned.cwd, "/elsewhere");
  assert.equal(prefs.mcpServers.search.url, "https://search.example/a");
  // The different "search" of W2 stays bound to W2, with its own credential.
  assert.deepEqual(prefs.mcp, { [W2]: { search: { transport: "http", url: "https://search.example/b", disabled: false } } });
  assert.deepEqual(Object.keys(prefs.mcpOAuth), [W2]);
  assert.deepEqual(result.kept, [{ workspace: W2, name: "search" }]);

  // Only workspaces that used a server get it; a disabled use grants nothing.
  assert.deepEqual(result.grants, [
    { workspace: W1, name: "docs" }, { workspace: W1, name: "local" }, { workspace: W1, name: "search" },
    { workspace: W2, name: "pinned" },
  ]);

  // OAuth follows the server to the profile, byte for byte.
  assert.deepEqual(prefs.mcpServerOAuth, { docs: JSON.parse(before).mcpOAuth[W1].docs });
  // Every encrypted blob survives exactly where its server lives; nothing is decrypted or duplicated.
  const after = JSON.stringify(prefs);
  for (const blob of ["ENC-DOCS-1", "ENC-OAUTH-DOCS", "ENC-OAUTH-SEARCH-B"]) assert.equal(after.split(blob).length - 1, 1, blob);
  assert.doesNotMatch(after, /ENC-DOCS-2/, "a duplicate server's stale credential is not kept");

  assert.deepEqual(migrateMcpPreferences(prefs), { changed: false, grants: [], kept: [] });
});

test("a server disabled everywhere stays disabled globally and grants nothing", () => {
  const prefs = { mcp: { [W1]: { quiet: { transport: "http", url: "https://quiet.example/", disabled: true } } } };
  const result = migrateMcpPreferences(prefs);
  assert.deepEqual(result.grants, []);
  assert.equal(prefs.mcpServers.quiet.disabled, true);
  assert.equal(prefs.mcp, undefined);
  assert.deepEqual(migrateMcpPreferences({}), { changed: true, grants: [], kept: [] });
});

test("each workspace sees global servers plus its own legacy entries; credentials follow the definition", () => {
  const prefs = legacyStore();
  migrateMcpPreferences(prefs);
  assert.deepEqual(desktopMcpServers(prefs, W3).scopes, { docs: "global", local: "global", search: "global", pinned: "global" });
  const two = desktopMcpServers(prefs, W2);
  assert.equal(two.scopes.search, "project");
  assert.equal(two.servers.search.url, "https://search.example/b");
  assert.equal(mcpServerScope(prefs, "search", W1), "global");
  assert.equal(mcpServerScope(prefs, "search", W2), "project");
  assert.equal(mcpServerScope(prefs, "missing", W2), undefined);
  // The user-level OAuth credential is the same in every workspace…
  assert.equal(storedMcpOAuth(prefs, "docs", W1).encrypted, "ENC-OAUTH-DOCS");
  assert.equal(storedMcpOAuth(prefs, "docs", W3).encrypted, "ENC-OAUTH-DOCS");
  // …while a workspace-bound server's credential never leaks to another workspace's server of that name.
  assert.equal(storedMcpOAuth(prefs, "search", W2).encrypted, "ENC-OAUTH-SEARCH-B");
  assert.equal(storedMcpOAuth(prefs, "search", W1), undefined);
  assert.equal(storedMcpOAuth({ mcpServers: { a: {} } }, "constructor", W1), undefined);
});

test("global servers are opt-in per project; config and legacy entries keep their defaults", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "penguin-mcp-grants-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = { mcpServers: {
    docs: { transport: "http", url: "https://docs.example/mcp" },
    legacy: { transport: "http", url: "https://legacy.example/" },
    harness: { transport: "http", url: "https://harness.example/" },
    shared: { transport: "http", url: "https://shared.example/", shareWithAntigravity: true },
  } };
  const entries = capabilityInventory(config, [], [], new Set(["shared"]), { docs: "global", legacy: "project", shared: "global" });
  const state = async (workspace, runtime, adapter) => Object.fromEntries(resolveCapabilities(entries, adapter,
    await new CapabilityStore(home, workspace, runtime).read()).map(({ id, state, reason }) => [id, reason === "opt-in" ? "opt-in" : state]));

  assert.deepEqual(entries.find(({ id }) => id === "mcp:docs").scope, "global");
  assert.deepEqual(entries.find(({ id }) => id === "mcp:harness").scope, "config");
  assert.deepEqual(await state(W1, "penguin", nativeCapabilities), {
    "mcp:docs": "opt-in", "mcp:legacy": "active", "mcp:harness": "active", "mcp:shared": "opt-in",
  });

  await grantMcpServers(home, [{ workspace: W1, name: "docs" }, { workspace: W1, name: "shared" }]);
  assert.equal((await state(W1, "penguin", nativeCapabilities))["mcp:docs"], "active");
  assert.equal((await state(W1, "antigravity", acpCapabilities))["mcp:shared"], "active");
  // Another project gained nothing.
  assert.equal((await state(W2, "penguin", nativeCapabilities))["mcp:docs"], "opt-in");

  // An explicit "off" in a project survives a later grant.
  const store = new CapabilityStore(home, W2, "penguin");
  await store.toggle(entries, nativeCapabilities, "mcp:docs", false);
  await grantMcpServers(home, [{ workspace: W2, name: "docs" }]);
  assert.equal((await store.read())["mcp:docs"], false);
  // Enabling through the project's capability toggle works for global servers.
  const enabled = await store.toggle(entries, nativeCapabilities, "mcp:docs", true);
  assert.equal(enabled.saved, true);
  assert.equal(enabled.entry.state, "active");
});
