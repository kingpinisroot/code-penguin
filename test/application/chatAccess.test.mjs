import assert from "node:assert/strict";
import { test } from "node:test";
import { limitToChat } from "../../src/application/chatAccess.ts";

test("a chat's saved preset narrows the sandbox and never widens it", () => {
  const modes = ["read-only", "workspace-write", "off"];
  const expected = {
    "read-only": ["read-only", "read-only", "read-only"],
    "workspace-write": ["read-only", "workspace-write", "workspace-write"],
    "full-access": modes, custom: modes, undefined: modes,
  };
  for (const [preset, results] of Object.entries(expected)) {
    modes.forEach((mode, index) => {
      const limited = limitToChat(mode, preset === "undefined" ? undefined : preset);
      assert.equal(limited.mode, results[index], `${preset} over ${mode}`);
      // Only a run that really got less access is told about it, in one line.
      assert.equal(Boolean(limited.notice), limited.mode !== mode, `${preset} over ${mode}`);
      if (limited.notice) assert.match(limited.notice, /^This chat is set to (Read Only|Workspace Write), so [^\n]+ Change the chat's permission in the desktop app\.$/);
    });
  }
});
