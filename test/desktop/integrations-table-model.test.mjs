import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildIntegrationRows,
  filterIntegrationRows,
  toolsLabel,
} from "../../src/desktop/integrations-table-model.ts";

const servers = [
  { name: "global-on", scope: "global", disabled: false, oauthStatus: "connected", enabledInProject: true },
  { name: "global-off", scope: "global", disabled: false, oauthStatus: null, enabledInProject: false },
  { name: "global-disabled", scope: "global", disabled: true, enabledInProject: true },
  { name: "project-one", scope: "project", custom: true, disabled: false, enabledInProject: true },
  { name: "custom-default", custom: true, disabled: false },
  { name: "config-default", disabled: false, enabledInProject: false },
];

test("buildIntegrationRows maps server fields, tool counts and status fallbacks", () => {
  const rows = buildIntegrationRows({
    servers,
    items: [
      { id: "mcp:global-on", status: "needs-setup" },
      { id: "mcp:project-one", status: "unavailable" },
    ],
    toolCounts: new Map([["global-on", 3], ["global-off", 0], ["project-one", 1]]),
  });
  const byName = Object.fromEntries(rows.map(row => [row.name, row]));

  assert.deepEqual(rows.map(row => row.id), servers.map(server => "mcp:" + server.name));
  assert.deepEqual(rows.map(row => row.name), servers.map(server => server.name));

  // Global servers use their reported OAuth state; local servers have none.
  assert.equal(byName["global-on"].oauth, "connected");
  assert.equal(byName["global-off"].oauth, null);
  assert.equal(byName["project-one"].oauth, null);
  assert.equal(byName["custom-default"].oauth, null);

  // Tools are known only after a check: missing counts stay null, never 0.
  assert.equal(byName["global-on"].tools, 3);
  assert.equal(byName["global-off"].tools, 0);
  assert.equal(byName["project-one"].tools, 1);
  assert.equal(byName["global-disabled"].tools, null);
  assert.equal(byName["custom-default"].tools, null);
  assert.equal(byName["config-default"].tools, null);

  // Status comes from the integrations items, then from disabled / project choice, else active.
  assert.equal(byName["global-on"].status, "needs-setup");
  assert.equal(byName["project-one"].status, "unavailable");
  assert.equal(byName["global-off"].status, "off");
  assert.equal(byName["global-disabled"].status, "off");
  assert.equal(byName["custom-default"].status, "active");
  assert.equal(byName["config-default"].status, "off");

  // Scope defaults: global/project stay as given, custom defaults to project, otherwise config.
  assert.equal(byName["global-on"].scope, "global");
  assert.equal(byName["project-one"].scope, "project");
  assert.equal(byName["custom-default"].scope, "project");
  assert.equal(byName["config-default"].scope, "config");

  // enabled is simply "not disabled".
  assert.equal(byName["global-on"].enabled, true);
  assert.equal(byName["global-disabled"].enabled, false);
  assert.equal(byName["project-one"].enabled, true);
});

test("only enabled global servers get a project switch", () => {
  const rows = buildIntegrationRows({ servers });
  const byName = Object.fromEntries(rows.map(row => [row.name, row]));
  assert.equal(byName["global-on"].projectSwitch, true);
  assert.equal(byName["global-off"].projectSwitch, false);
  assert.equal(byName["global-disabled"].projectSwitch, null, "a disabled server has no per-project switch");
  assert.equal(byName["project-one"].projectSwitch, null, "project servers are not opt-in per project");
  assert.equal(byName["custom-default"].projectSwitch, null);
  assert.equal(byName["config-default"].projectSwitch, null, "penguin.json servers are not opt-in per project");
  for (const row of rows) {
    assert.equal(row.projectSwitch !== null, row.scope === "global" && row.enabled);
  }
});

test("filterIntegrationRows matches every query word in the server name plus scope and status", () => {
  const rows = buildIntegrationRows({
    servers,
    items: [{ id: "mcp:global-on", status: "needs-setup" }],
    toolCounts: new Map([["global-on", 3]]),
  });
  assert.equal(filterIntegrationRows(rows).length, rows.length);
  assert.equal(filterIntegrationRows(rows, {}).length, rows.length);
  assert.equal(filterIntegrationRows(rows, { query: "   " }).length, rows.length);

  assert.deepEqual(filterIntegrationRows(rows, { query: "GLOBAL" }).map(row => row.name),
    ["global-on", "global-off", "global-disabled"]);
  assert.deepEqual(filterIntegrationRows(rows, { query: "global  on" }).map(row => row.name), ["global-on"]);
  assert.deepEqual(filterIntegrationRows(rows, { query: "global off" }).map(row => row.name), ["global-off"]);
  assert.deepEqual(filterIntegrationRows(rows, { query: "missing" }), []);

  assert.deepEqual(filterIntegrationRows(rows, { scope: "global" }).map(row => row.name),
    ["global-on", "global-off", "global-disabled"]);
  assert.deepEqual(filterIntegrationRows(rows, { scope: "project" }).map(row => row.name),
    ["project-one", "custom-default"]);
  assert.deepEqual(filterIntegrationRows(rows, { scope: "config" }).map(row => row.name), ["config-default"]);

  assert.deepEqual(filterIntegrationRows(rows, { status: "needs-setup" }).map(row => row.name), ["global-on"]);
  assert.deepEqual(filterIntegrationRows(rows, { status: "off" }).map(row => row.name), ["global-off", "global-disabled", "config-default"]);
  assert.deepEqual(filterIntegrationRows(rows, { status: "active" }).map(row => row.name), ["project-one", "custom-default"]);

  // Filters combine and are case-insensitive.
  assert.deepEqual(filterIntegrationRows(rows, { query: "global", scope: "global", status: "off" }).map(row => row.name),
    ["global-off", "global-disabled"]);
  assert.deepEqual(filterIntegrationRows(rows, { query: "global", scope: "project" }), []);
  // The ID is not searched, only the server name.
  assert.deepEqual(filterIntegrationRows(rows, { query: "mcp:" }), []);
});

test("toolsLabel never fakes a count for an unchecked server", () => {
  assert.equal(toolsLabel(null), "Not checked");
  assert.equal(toolsLabel(0), "0 tools");
  assert.equal(toolsLabel(1), "1 tool");
  assert.equal(toolsLabel(2), "2 tools");
  assert.equal(toolsLabel(12), "12 tools");
  assert.notEqual(toolsLabel(null), "0 tools");
  assert.notEqual(toolsLabel(null), "0 tool");
});
