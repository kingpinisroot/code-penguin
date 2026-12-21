import assert from "node:assert/strict";
import { test } from "node:test";

import { isSecretName, scrubSecretText, scrubSecretValue, SECRET_LIMITS, secretValueError, SecretVault } from "../../src/desktop/secret-vault.ts";

test("secret names are plain environment variable names that the shell does not rely on", () => {
  for (const name of ["GEMINI_API_KEY", "TOKEN", "A1_B2"]) assert.equal(isSecretName(name), true, name);
  for (const name of ["", "gemini_key", "1KEY", "_KEY", "KEY-1", "PATH", "HOME", "LD_PRELOAD", "LD_ANYTHING", "BASH_ENV",
    "BASH_FUNC_X", "A".repeat(65), 42, undefined]) {
    assert.equal(isSecretName(name), false, String(name));
  }
});

test("entered values are checked without echoing them", () => {
  assert.equal(secretValueError("abcd"), undefined);
  for (const value of [undefined, "", "abc", "two\nlines", "nul\0", "x".repeat(SECRET_LIMITS.valueBytes + 1)]) {
    const problem = secretValueError(value);
    assert.ok(problem, JSON.stringify(value)?.slice(0, 20));
    if (typeof value === "string" && value) assert.ok(!problem.includes(value));
  }
});

test("the vault keeps values per chat, gives one command its environment and moves a run's secrets to its chat", () => {
  const vault = new SecretVault();
  vault.store("run:1", { DEMO_TOKEN: "first-value" });
  assert.deepEqual(vault.environment("run:1", ["DEMO_TOKEN"]), { DEMO_TOKEN: "first-value" });
  assert.throws(() => vault.environment("run:1", ["OTHER"]), (error) => /No secret named OTHER/.test(error.message) &&
    !error.message.includes("first-value"));
  assert.throws(() => vault.environment("chat-2", ["DEMO_TOKEN"]), /No secret named DEMO_TOKEN/, "chats do not share secrets");

  vault.store("chat-1", { DEMO_TOKEN: "older", KEEP: "kept-value" });
  vault.move("run:1", "chat-1");
  assert.deepEqual(vault.names("run:1"), []);
  assert.deepEqual(vault.environment("chat-1", ["DEMO_TOKEN", "KEEP"]), { DEMO_TOKEN: "first-value", KEEP: "kept-value" });
  // A replaced value is no longer set for commands, but output that still holds it is scrubbed.
  assert.deepEqual([...vault.values("chat-1")].sort(), ["first-value", "kept-value", "older"]);
  vault.store("chat-1", { KEEP: "kept-again" });
  assert.deepEqual(vault.environment("chat-1", ["KEEP"]), { KEEP: "kept-again" });
  assert.ok(vault.values("chat-1").includes("kept-value"));
  assert.throws(() => vault.store("chat-1", { "bad-name": "value-1" }), /Invalid secret/);
  assert.throws(() => vault.store("chat-1", { SHORT: "abc" }), /Invalid secret/);
  const many = Object.fromEntries(Array.from({ length: SECRET_LIMITS.perChat }, (_, index) => [`K${index}`, "value-x"]));
  assert.throws(() => vault.store("chat-1", many), /at most 32/);
  vault.clear("chat-1");
  assert.deepEqual(vault.values("chat-1"), []);
});

test("scrubbing removes values as is and escaped inside JSON, in nested results", () => {
  const value = 'pa"ss\\word';
  const json = JSON.stringify({ out: `token=${value}` });
  assert.equal(scrubSecretText(json, [value]), JSON.stringify({ out: "token=[redacted]" }));
  assert.equal(scrubSecretText(`a ${value} b`, [value]), "a [redacted] b");
  assert.equal(scrubSecretText("nothing here", []), "nothing here");
  assert.deepEqual(scrubSecretValue({ stdout: "key=abcd1234\n", nested: [{ [`k-abcd1234`]: "abcd1234" }], code: 0 }, ["abcd1234"]),
    { stdout: "key=[redacted]\n", nested: [{ "k-[redacted]": "[redacted]" }], code: 0 });
  // The longer of two overlapping values is replaced first.
  assert.equal(scrubSecretText("abcd-1234-xyz", ["abcd", "abcd-1234"]), "[redacted]-xyz");
});
