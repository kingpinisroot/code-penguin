import assert from "node:assert/strict";
import test from "node:test";
import { applyCommandChoice, commandRows, filterChoices, getCommandMatch, moveMenuCursor, parseCommand } from "../../tui/src/commands.ts";

test("the slash menu discovers only contextual actions and matches aliases and descriptions", () => {
  const empty = { hasProject: true, canEdit: false };
  const initial = getCommandMatch("/", empty);
  assert.equal(initial.mode, "commands");
  assert.ok(initial.rows.some(({ id }) => id === "models"));
  assert.ok(initial.rows.every(({ id }) => !["rename", "undo", "redo", "editor", "abort"].includes(id)));
  assert.equal(getCommandMatch("/mod", empty).rows[0].id, "models");
  assert.equal(getCommandMatch("/QUIT", empty).rows[0].id, "exit");
  assert.equal(getCommandMatch("/token", { ...empty, hasSession: true }).rows[0].id, "usage");
  assert.equal(getCommandMatch("ordinary prompt", empty), undefined);
  assert.deepEqual(filterChoices(commandRows(empty), "choose provider").map(({ id }) => id), ["provider"]);
});

test("command visibility reflects the active run and conversation history", () => {
  const ids = (context) => commandRows(context).map(({ id }) => id);
  const session = { hasProject: true, hasSession: true, hasMessages: true, canUndo: true };
  assert.ok(ids(session).includes("undo"));
  assert.ok(ids(session).includes("compact"));
  assert.ok(!ids(session).includes("redo"));
  assert.ok(ids({ ...session, canRedo: true }).includes("redo"));
  assert.ok(ids({ ...session, running: true }).includes("abort"));
  assert.ok(!ids({ ...session, running: true }).includes("rename"));
  assert.deepEqual(getCommandMatch("/undo", { ...session, canUndo: false, canRedo: true }).rows, []);
});

test("argument completion constructs executable input and invalid commands produce actionable errors", () => {
  const context = { hasSession: true };
  const choices = [
    { id: "local-long", label: "Local · llama3.1", value: "ollama llama3.1" },
    { id: "local", label: "Local · llama3", description: "Local inference", value: "ollama llama3" },
    { id: "mock", label: "Mock", description: "Offline tests", value: "mock mock" },
  ];
  const populated = getCommandMatch("/model ", context, (id) => id === "models" ? choices : []);
  assert.deepEqual(populated.rows, choices);
  const match = getCommandMatch("/model ollama llama3", context, (id) => id === "models" ? choices : []);
  assert.equal(match.mode, "arguments");
  assert.deepEqual(match.rows.map(({ id }) => id), ["local", "local-long"]);
  const selected = applyCommandChoice(match, match.rows[0]);
  assert.deepEqual(parseCommand(selected, context), { id: "models", args: "ollama llama3" });
  assert.deepEqual(parseCommand("/rename Title with spaces", context), { id: "rename", args: "Title with spaces" });
  assert.deepEqual(parseCommand("/q", context), { id: "exit", args: "" });
  assert.throws(() => parseCommand("/nonsense", context), /Unknown command.*\/help/);
  assert.throws(() => parseCommand("/rename", {}), /unavailable/);
  assert.throws(() => parseCommand("/exit extra", context), /does not accept arguments/);
});

test("menu navigation wraps and an empty menu cannot select a row", () => {
  assert.equal(moveMenuCursor(0, -1, 3), 2);
  assert.equal(moveMenuCursor(2, 1, 3), 0);
  assert.equal(moveMenuCursor(0, 1, 0), 0);
});
