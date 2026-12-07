import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ActionPicker } from "../src/commandMenu";
import { commandRows } from "../src/commands";
import { CommandPrompt } from "../src/commandPrompt";

test("the palette filters descriptions and aliases and handles arrows, Enter, and Escape", async () => {
  const selected: string[] = [];
  let closed = false;
  const view = await testRender(
    <ActionPicker title="Actions" rows={commandRows({ hasProject: true })}
      onChoose={(row) => selected.push(row.value)} onClose={() => { closed = true; }} />,
    { width: 90, height: 24, kittyKeyboard: true },
  );
  try {
    await view.waitForFrame((frame) => frame.includes("Browse or select a model"));
    await act(async () => { view.mockInput.pressKey("ARROW_DOWN"); });
    view.mockInput.pressEnter();
    expect(selected).toEqual(["/connect"]);
    await act(async () => { await view.mockInput.typeText("quit"); });
    await view.waitForFrame((frame) => frame.includes("/exit") && !frame.includes("/connect"));
    view.mockInput.pressEnter();
    expect(selected).toEqual(["/connect", "/exit"]);
    view.mockInput.pressEscape();
    await view.waitFor(() => closed);
  } finally {
    await act(async () => { await view.dispose(); });
  }
});

test("masked credential input consumes keystrokes before a focused composer", async () => {
  const composer: string[] = [];
  const entered: string[] = [];
  const view = await testRender(<box flexDirection="column">
    <CommandPrompt spec={{ title: "API key", secret: true, submit: (value) => entered.push(value) }} close={() => {}} />
    <input focused onInput={(value) => composer.push(value)} />
  </box>, { width: 90, height: 24 });
  try {
    await act(async () => { await view.mockInput.typeText("fixture"); });
    view.mockInput.pressEnter();
    expect(entered).toEqual(["fixture"]);
    expect(composer).toEqual([]);
  } finally { await act(async () => { await view.dispose(); }); }
});
