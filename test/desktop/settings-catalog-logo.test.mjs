import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { mountCatalog } from "../../src/desktop/settings-catalog-ui.ts";

/** Just enough of an element for the fixed model list. */
const el = () => ({
  dataset: {}, append() {}, prepend() {}, replaceChildren() {}, setAttribute() {}, contains: () => false,
});

test("a model's logo follows its configured model ID, then the entry ID", async (t) => {
  globalThis.document = { activeElement: null };
  t.after(() => { delete globalThis.document; });
  const entry = (id, configuration) => ({
    id, kind: "model", name: `Name of ${id}`, description: "", version: "1.0.0", author: "Test",
    installed: false, action: "configure", requiresNetwork: false, ...(configuration ? { configuration } : {}),
  });
  const logos = [];
  const catalog = mountCatalog({
    hosts: [{ ...el(), closest: () => null, dataset: { catalogHost: "model" } }],
    modelFamilyLogo: (...args) => { logos.push(args); return "models"; },
    el, button: el, icon: el, statePanel: el, native: () => true, install: {}, manage: () => {},
    request: async () => ({ entries: [
      entry("quick-setup", { providerName: "Example", baseUrl: "https://example.com/v1", modelId: "claude-test" }),
      entry("plain-entry"),
    ] }),
  });
  catalog.open();
  await settled();
  assert.deepEqual(logos, [["claude-test", "Name of quick-setup"], ["plain-entry", "Name of plain-entry"]]);
});
