// What the window says about vendor trust in an untrusted project (SECURITY.md).
import assert from "node:assert/strict";
import { test } from "node:test";

import { trustBannerText, trustDescription } from "../../src/desktop/permissions-trust-ui.ts";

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
    assert.match(text, /omits --trust-workspace.*Muse Code still honors folders trusted in ~\/\.config\/muse\/trust\.json/);
  }
  assert.doesNotMatch(trustDescription({ trusted: true }), /Antigravity|Muse Code/);
});
