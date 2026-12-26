import assert from "node:assert/strict";
import { test } from "node:test";
import { limitText, resultLimit } from "../../src/desktop/run-cockpit-status.ts";

const names = { penguin: "Penguin", claude: "Claude Code", antigravity: "Antigravity" };
const vendor = { stopReason: "max-turns", limit: { kind: "turns", source: "provider", continuable: true } };

test("a provider turn limit names the runtime that ran, with a neutral fallback", () => {
  assert.equal(limitText(resultLimit(vendor, "claude"), names), "Claude Code reached its own turn limit.");
  assert.equal(limitText(resultLimit(vendor, "antigravity"), names), "Antigravity reached its own turn limit.");
  // Saved chats state only the stop reason.
  assert.equal(limitText(resultLimit({ stopReason: "max-turns" }, "claude"), names), "Claude Code reached its own turn limit.");
  assert.equal(limitText(resultLimit(vendor, "codex"), names), "The agent reached its own turn limit.");
  assert.equal(limitText(vendor.limit, names), "The agent reached its own turn limit.");
});

test("other limits keep their text", () => {
  assert.equal(limitText(resultLimit({ stopReason: "max-turns", turnLimit: { maxTurns: 50 } }, "penguin"), names),
    "Reached the Penguin turn limit (50 turns). Adjust it in Settings.");
  assert.equal(limitText(resultLimit({ stopReason: "truncated" }, "claude"), names), "The provider truncated the response at its output limit.");
  assert.equal(resultLimit({ stopReason: "complete" }, "claude"), null);
});
