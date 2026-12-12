import assert from "node:assert/strict";
import { test } from "node:test";

import { derivePermissionPreset, isApprovalMode, isPermissionPreset, isShellMode,
  resolvePermissionPreset } from "../../src/desktop/permissions.ts";

test("the three explicit presets always mean the same sandbox scope", () => {
  assert.deepEqual(resolvePermissionPreset("read-only"), { preset: "read-only", approval: "bypass", shell: "read-only" });
  assert.deepEqual(resolvePermissionPreset("workspace-write"), { preset: "workspace-write", approval: "bypass", shell: "workspace-write" });
  assert.deepEqual(resolvePermissionPreset("full-access"), { preset: "full-access", approval: "bypass", shell: "off" });
});

test("custom falls back to the saved runtime defaults", () => {
  assert.deepEqual(resolvePermissionPreset("custom", { approval: "accept-edits", shell: "workspace-write" }),
    { preset: "custom", approval: "accept-edits", shell: "workspace-write" });
  assert.deepEqual(resolvePermissionPreset("custom", {}),
    { preset: "custom", approval: undefined, shell: "workspace-write" });
});

test("saved configuration is labeled without changing its meaning", () => {
  assert.equal(derivePermissionPreset("bypass", "off"), "full-access");
  assert.equal(derivePermissionPreset("bypass", "read-only"), "read-only");
  assert.equal(derivePermissionPreset("bypass", "workspace-write"), "workspace-write");
  assert.equal(derivePermissionPreset("plan", "workspace-write"), "read-only");
  assert.equal(derivePermissionPreset("accept-edits", "workspace-write"), "workspace-write");
  assert.equal(derivePermissionPreset("default", "workspace-write"), "custom");
});

test("preset and mode validators reject unknown values", () => {
  assert.equal(isPermissionPreset("full-access"), true);
  assert.equal(isPermissionPreset("everything"), false);
  assert.equal(isApprovalMode("bypass"), true);
  assert.equal(isApprovalMode("auto"), false);
  assert.equal(isShellMode("off"), true);
  assert.equal(isShellMode("danger-full-access"), false);
});
