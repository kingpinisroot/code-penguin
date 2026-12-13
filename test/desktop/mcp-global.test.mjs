import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { desktopMcpServers, grantMcpServers, mcpServerScope, migrateMcpPreferences, startDesktop, storedMcpOAuth } from "../../dist/desktop/server.mjs";

/**
 * A preference store with Electron's MCP semantics over one shared profile:
 * global servers and credentials, plus legacy workspace-bound entries.
 */
function profile(store) {
  const lookups = [];
  return {
    store, lookups,
    get: (workspace) => {
      const { servers, scopes } = desktopMcpServers(store, workspace);
      return Object.keys(servers).length ? { mcp: servers, mcpScopes: scopes } : {};
    },
    save: async (update, workspace) => {
      if (update.kind !== "mcp") return;
      const target = mcpServerScope(store, update.name, workspace) === "project" ? store.mcp[workspace] : (store.mcpServers ??= {});
      target[update.name] = { transport: "http", url: update.url };
    },
    key: async () => undefined,
    keyStorage: () => true,
    mcpAuthToken: async (name, workspace) => {
      lookups.push(["token", name, workspace]);
      return mcpServerScope(store, name, workspace) ? "plain-secret-token" : undefined;
    },
    mcpOAuth: async (name, workspace) => {
      const saved = storedMcpOAuth(store, name, workspace);
      return saved && { ...saved, accessToken: `oauth-secret-${saved.encrypted}` };
    },
    saveMcpOAuth: async () => {},
  };
}

async function open(t, home, cwd, preferences) {
  const { url, server } = await startDesktop({ cwd, preferences });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, body: /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text };
  };
  return { call };
}

test("global MCP servers follow the profile across workspaces without granting projects access", { timeout: 30_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-mcp-global-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const one = join(root, "one");
  const two = join(root, "two");
  await Promise.all([mkdir(home), mkdir(one), mkdir(two)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });

  // A legacy store: "docs" was configured in workspace one only.
  const store = {
    mcp: { [one]: { docs: { transport: "http", url: "https://docs.example/mcp", authType: "bearer", authToken: "ENC-BLOB", disabled: false } } },
    mcpOAuth: { [one]: { docs: { encrypted: "ENC-OAUTH", tokenEndpoint: "https://docs.example/token", clientId: "c", resource: "https://docs.example/mcp" } } },
  };
  const migrated = migrateMcpPreferences(store);
  assert.deepEqual(migrated.grants.map(({ workspace, name }) => [workspace, name]), [[one, "docs"]]);
  await grantMcpServers(home, migrated.grants);
  const preferences = profile(store);

  const first = await open(t, home, one, preferences);
  const second = await open(t, home, two, preferences);
  const docsIn = async (desktop) => (await desktop.call("/api/bootstrap")).body.mcp.find(({ name }) => name === "docs");

  // Workspace one keeps what it had; workspace two sees the server but has no access.
  assert.deepEqual(await docsIn(first).then(({ scope, enabledInProject, oauthStatus }) => ({ scope, enabledInProject, oauthStatus })),
    { scope: "global", enabledInProject: true, oauthStatus: "connected" });
  const elsewhere = await docsIn(second);
  assert.deepEqual([elsewhere.scope, elsewhere.enabledInProject, elsewhere.projectOptIn], ["global", false, true]);
  // The OAuth credential belongs to the server and profile, so it reads as connected everywhere.
  assert.equal(elsewhere.oauthStatus, "connected");
  const capabilities = (await second.call("/api/capabilities?runtime=penguin&includeInactive=true")).body.entries;
  assert.deepEqual(capabilities.filter(({ type }) => type === "mcp").map(({ id, state, reason, scope }) => [id, state, reason, scope]),
    [["mcp:docs", "disabled", "opt-in", "global"]]);

  // Secrets never appear in API responses.
  for (const desktop of [first, second]) {
    for (const route of ["/api/bootstrap", "/api/capabilities?runtime=penguin&includeInactive=true", "/api/mcp/oauth/status?name=docs"]) {
      assert.doesNotMatch((await desktop.call(route)).text, /ENC-BLOB|ENC-OAUTH|plain-secret|oauth-secret/);
    }
  }

  // Opting in from workspace two is an explicit per-project choice.
  const enabled = await second.call("/api/capabilities", "PATCH", { runtime: "penguin", id: "mcp:docs", enabled: true });
  assert.equal(enabled.status, 200);
  assert.equal((await docsIn(second)).enabledInProject, true);

  // A server added while workspace one is open is enabled there only.
  const saved = await first.call("/api/preferences", "PUT", { kind: "mcp", name: "notes", url: "https://notes.example/mcp" });
  assert.equal(saved.status, 200);
  assert.equal(store.mcpServers.notes.url, "https://notes.example/mcp");
  const notes = async (desktop) => (await desktop.call("/api/bootstrap")).body.mcp.find(({ name }) => name === "notes");
  assert.equal((await notes(first)).enabledInProject, true);
  assert.deepEqual([(await notes(second)).scope, (await notes(second)).enabledInProject], ["global", false]);
});
