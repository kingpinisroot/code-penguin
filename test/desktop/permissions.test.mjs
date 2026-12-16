import assert from "node:assert/strict";
import { test } from "node:test";

import { derivePermissionPreset, isApprovalMode, isPermissionPreset, isShellMode, requiresFullAccessConfirmation,
  resolveEffectiveAccess, resolvePermissionPreset } from "../../src/desktop/permissions.ts";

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

test("effective access maps every preset to its runtime policy", () => {
  assert.deepEqual(resolveEffectiveAccess("read-only"),
    { preset: "read-only", approval: "bypass", shell: "read-only", policy: "read-only", isFullAccess: false });
  assert.deepEqual(resolveEffectiveAccess("workspace-write"),
    { preset: "workspace-write", approval: "bypass", shell: "workspace-write", policy: "workspace-write", isFullAccess: false });
  assert.deepEqual(resolveEffectiveAccess("full-access"),
    { preset: "full-access", approval: "bypass", shell: "off", policy: "full-access", isFullAccess: true });
  assert.deepEqual(resolveEffectiveAccess("custom", { approval: "default", shell: "off" }),
    { preset: "custom", approval: "default", shell: "off", policy: "full-access", isFullAccess: true });
  assert.deepEqual(resolveEffectiveAccess("custom", { approval: "accept-edits", shell: "read-only" }),
    { preset: "custom", approval: "accept-edits", shell: "read-only", policy: "read-only", isFullAccess: false });
  assert.equal(resolveEffectiveAccess("custom").policy, "workspace-write");
  // Explicit presets ignore the fallback shell.
  assert.equal(resolveEffectiveAccess("workspace-write", { shell: "off" }).isFullAccess, false);
});

test("Full Access confirmation is required only when access widens or a handoff carries it", () => {
  const full = resolveEffectiveAccess("full-access");
  const customOff = resolveEffectiveAccess("custom", { shell: "off" });
  const restricted = resolveEffectiveAccess("workspace-write");
  assert.equal(requiresFullAccessConfirmation(full, restricted), true);
  assert.equal(requiresFullAccessConfirmation(full, undefined), true);
  assert.equal(requiresFullAccessConfirmation(customOff, restricted), true, "custom without a sandbox is Full Access");
  assert.equal(requiresFullAccessConfirmation(full, full), false);
  assert.equal(requiresFullAccessConfirmation(full, customOff), false);
  assert.equal(requiresFullAccessConfirmation(customOff, full), false);
  assert.equal(requiresFullAccessConfirmation(restricted, full), false);
  assert.equal(requiresFullAccessConfirmation(restricted, undefined), false);
  assert.equal(requiresFullAccessConfirmation(full, full, true), true, "a handoff always confirms Full Access");
  assert.equal(requiresFullAccessConfirmation(customOff, customOff, true), true);
  assert.equal(requiresFullAccessConfirmation(restricted, full, true), false);
});
