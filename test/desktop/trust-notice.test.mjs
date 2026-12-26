// What the window says about an untrusted project: Antigravity's CLI is the exception to every promise (SECURITY.md).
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
  for (const runtime of ["antigravity", ...others]) {
    assert.equal(trustBannerText(undefined, runtime), "");
    assert.equal(trustBannerText({ trusted: true }, runtime), "");
    assert.match(trustBannerText({ trusted: true, review: true }, runtime), /^Project settings changed/);
  }
});

test("the description of an untrusted project names the Antigravity exception", () => {
  assert.match(trustDescription(untrusted), /^Untrusted workspace\. Project hooks[\s\S]*Antigravity is the exception: its CLI decides itself/);
  assert.doesNotMatch(trustDescription({ trusted: true }), /Antigravity/);
});
