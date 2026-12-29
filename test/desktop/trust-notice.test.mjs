// What the window says about vendor trust in an untrusted project (SECURITY.md).
import assert from "node:assert/strict";
import { test } from "node:test";

import { mountPermissionsTrust, trustBannerText, trustDescription } from "../../src/desktop/permissions-trust-ui.ts";

const untrusted = { trusted: false };
const others = ["penguin", "codex", "opencode", "claude"];

test("the banner of an untrusted project warns that Antigravity can load its files", () => {
  assert.match(trustBannerText(untrusted, "antigravity"), /^Untrusted workspace · Antigravity can still load this project’s hooks/);
  assert.doesNotMatch(trustBannerText(untrusted, "antigravity"), /restricted/);
  for (const runtime of others) assert.equal(trustBannerText(untrusted, runtime), "Untrusted workspace · Project settings are restricted.");
});

test("the banner stays the same for every runtime once the project is trusted", () => {
  for (const runtime of ["antigravity", "muse", ...others]) {
    assert.equal(trustBannerText(undefined, runtime), "");
    assert.equal(trustBannerText({ trusted: true }, runtime), "");
    assert.match(trustBannerText({ trusted: true, review: true }, runtime), /^Project settings changed/);
  }
});

test("the untrusted description and Muse banner explain the limits of vendor trust controls", () => {
  assert.match(trustDescription(untrusted), /^Untrusted workspace\. Project hooks[\s\S]*Antigravity decides for itself/);
  for (const text of [trustDescription(untrusted), trustBannerText(untrusted, "muse")]) {
    assert.match(text, /omits --trust-workspace.*Muse Code still honors folders trusted in \$XDG_CONFIG_HOME\/muse\/trust\.json/);
    assert.match(text, /~\/\.config\/muse\/trust\.json when XDG_CONFIG_HOME is unset/);
  }
  assert.doesNotMatch(trustDescription({ trusted: true }), /Antigravity|Muse Code/);
});

test("Muse permission notes follow boot trust and refresh immediately when trust changes", () => {
  const state = { boot: { trust: { trusted: true } } };
  const elements = {};
  const element = () => ({ dataset: {}, addEventListener() {}, setAttribute() {}, removeAttribute() {}, append() {},
    firstElementChild: { setAttribute() {} }, querySelector: () => ({}), replaceChildren() {} });
  let note;
  const ui = mountPermissionsTrust({
    state, $: (id) => elements[id] ??= element(), activeRuntime: () => "muse", providerRuntime: () => false,
    pendingHandoff() {}, activeProject() {}, runtimeInfo() {}, ariaShortcut() {}, describeDisabled() {},
    button: element, icon() {}, el(tag, text, className) {
      if (className === "permission-note") note = text;
      return element();
    },
  });
  for (const preset of ["read-only", "workspace-write"]) {
    state.permission = preset;
    ui.renderPermission();
    const trusted = note;
    ui.renderTrust(untrusted);
    const restricted = note;
    for (const text of [trusted, restricted]) {
      assert.match(text, /own permission rules first.*asks Penguin before unmatched tools/);
      if (preset === "read-only") assert.match(text, /--disable-write --disable-shell --sandbox-network restricted/);
      else assert.match(text, /keeps its own sandboxed shell.*asks Penguin before unmatched commands/);
    }
    assert.match(restricted, /shell is not attached in untrusted workspaces/);
    if (preset === "read-only") {
      assert.match(trusted, /without approval in Penguin’s read-only sandbox when available.*no shell commands run/);
      assert.match(restricted, /no shell commands run/);
    } else {
      assert.match(trusted, /sandbox is available.*--disable-shell.*commands run in Penguin’s sandbox/);
      assert.doesNotMatch(restricted, /--disable-shell/);
    }
    ui.renderTrust({ trusted: true, review: true });
    assert.match(note, /Changed project settings are waiting for your review; no agent starts and Penguin’s shell is withheld/);
    assert.doesNotMatch(note, /Penguin’s (?:read-only )?sandbox/);
    ui.renderTrust({ trusted: true });
    assert.equal(note, trusted);
  }
});
