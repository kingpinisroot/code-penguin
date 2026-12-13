import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";

import { sanitizeTerminalText, sanitizeTerminalValue } from "../../src/ui/terminalText.ts";
import { TTYUI } from "../../src/ui/tty.ts";

const ESC = "\x1b";
// Anything a terminal could interpret: C0 except tab/newline, DEL, and C1.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

test("OSC sequences are removed, including clipboard writes and hyperlinks", () => {
  assert.equal(sanitizeTerminalText(`a${ESC}]52;c;cm0gLXJmIH4=\x07b`), "ab");
  assert.equal(sanitizeTerminalText(`a${ESC}]52;c;cm0gLXJmIH4=${ESC}\\b`), "ab");
  assert.equal(sanitizeTerminalText(`${ESC}]8;;https://evil.example${ESC}\\docs.example.com${ESC}]8;;${ESC}\\`), "docs.example.com");
  assert.equal(sanitizeTerminalText(`${ESC}]0;fake title\x07ok`), "ok");
  // An unterminated string swallows the rest instead of leaking its opener.
  assert.equal(sanitizeTerminalText(`keep${ESC}]52;c;AAAA`), "keep");
  assert.equal(sanitizeTerminalText(`x${ESC}P1$qm${ESC}\\y${ESC}_apc${ESC}\\z`), "xyz");
});

test("CSI sequences, cursor movement and colors are removed", () => {
  assert.equal(sanitizeTerminalText(`${ESC}[31mred${ESC}[0m`), "red");
  assert.equal(sanitizeTerminalText(`line${ESC}[2A${ESC}[2K${ESC}[1;1Hoverwrite`), "lineoverwrite");
  assert.equal(sanitizeTerminalText(`${ESC}[?1049h${ESC}[?25l${ESC}[6n`), "");
  assert.equal(sanitizeTerminalText(`a${ESC}7${ESC}8${ESC}c${ESC}(0b`), "ab");
  assert.equal(sanitizeTerminalText(`tail${ESC}`), "tail");
  assert.equal(sanitizeTerminalText(`tail${ESC}[`), "tail");
});

test("8-bit C1 controls are removed", () => {
  assert.equal(sanitizeTerminalText("a\u009b31mb"), "ab");
  assert.equal(sanitizeTerminalText("a\u009d52;c;Zm9v\u0007b"), "ab");
  assert.equal(sanitizeTerminalText("a\u009d8;;https://x\u009clink\u009d8;;\u009cb"), "alinkb");
  assert.equal(sanitizeTerminalText("a\u0090dcs\u009cb\u0085c"), "abc");
});

test("embedded control characters are removed while line breaks and tabs stay", () => {
  assert.equal(sanitizeTerminalText("a\tb\nc"), "a\tb\nc");
  assert.equal(sanitizeTerminalText("one\r\ntwo"), "one\ntwo");
  // A bare carriage return cannot overwrite text already on the line.
  assert.equal(sanitizeTerminalText("safe\rmalicious"), "safe\nmalicious");
  assert.equal(sanitizeTerminalText("a\bb\0c\x07d\x7fe\x0bf\x0cg"), "abcdefg");
  assert.equal(sanitizeTerminalText("ünïcödé ✓ 日本"), "ünïcödé ✓ 日本");
});

test("sanitized text never yields a partial sequence at any truncation point", () => {
  const hostile = `start${ESC}]52;c;AAAA\x07mid${ESC}[31mred${ESC}[0m\u009b2J${ESC}]8;;u${ESC}\\link${ESC}]8;;${ESC}\\end`;
  const clean = sanitizeTerminalText(hostile);
  assert.equal(clean, "startmidredlinkend");
  for (let cut = 0; cut <= hostile.length; cut++) {
    // Sanitizing a raw cut, then cutting sanitized text, both stay inert.
    assert.doesNotMatch(sanitizeTerminalText(hostile.slice(0, cut)), CONTROL, `raw cut ${cut}`);
    assert.doesNotMatch(clean.slice(0, cut), CONTROL, `clean cut ${cut}`);
  }
  for (let round = 0; round < 500; round++) {
    let input = "";
    for (let index = 0; index < 40; index++) input += String.fromCharCode(Math.floor(Math.random() * 0xa0));
    assert.doesNotMatch(sanitizeTerminalText(input), CONTROL, JSON.stringify(input));
  }
});

test("values are sanitized deeply, including keys", () => {
  const value = sanitizeTerminalValue({ [`k${ESC}[2J`]: [`v${ESC}]52;c;x\x07`, { nested: "\u009b1mok" }], n: 3, b: true, z: null });
  assert.deepEqual(value, { k: ["v", { nested: "ok" }], n: 3, b: true, z: null });
});

test("the TUI ships an identical copy of the sanitizer", async () => {
  const [core, tui] = await Promise.all([
    readFile(new URL("../../src/ui/terminalText.ts", import.meta.url), "utf8"),
    readFile(new URL("../../tui/src/terminalText.ts", import.meta.url), "utf8"),
  ]);
  assert.equal(tui, core);
});

test("the TTY renderer sanitizes event text and truncates only clean text", async () => {
  const err = new PassThrough();
  const ui = new TTYUI(new PassThrough(), err);
  const result = `${ESC}]52;c;cm0=\x07` + `${ESC}[31m${"x".repeat(3998)}${ESC}[0m` + "tail";
  await ui.onEvent({ type: "tool_end", data: { tool: `mcp${ESC}[2Ktool`, result } });
  await ui.onEvent({ type: "tool_error", data: { tool: "t", error: `bad\u009b2J` } });
  await ui.onEvent({ type: "log", data: `log${ESC}]8;;https://evil${ESC}\\label${ESC}]8;;${ESC}\\` });
  await ui.onEvent({ type: "diff", data: { path: `a${ESC}[1A.ts`, before: `old${ESC}[2K`, after: "new\rhidden" } });
  await ui.onEvent({ type: "spin", data: `work${ESC}[2Jing` });
  const written = err.read().toString();
  // The spinner's leading carriage return is the renderer's own.
  const spinner = written.lastIndexOf("\r");
  assert.match(written.slice(spinner), /^\r\S working$/);
  assert.doesNotMatch(written.slice(0, spinner), CONTROL);
  assert.match(written, /mcptool/);
  assert.match(written, /loglabel/);
  assert.match(written, /new\nhidden/);
  assert.match(written, /\.\.\. \(truncated\)/);

  const diff = await ui.renderDiff(`old${ESC}]52;c;x\x07`, "new", `p${ESC}[2J`);
  // Only the renderer's own color sequences remain.
  assert.equal(diff.replace(/\x1b\[[0-9;]*m/g, ""), "p\n  old\n+ new\n");
});

test("CLI output to a terminal is sanitized while pipes stay unchanged", async () => {
  const { main } = await import("../../src/cli.ts");
  const terminal = Object.assign(new PassThrough(), { isTTY: true });
  assert.equal(await main({ argv: [`bogus${ESC}]52;c;Zm9v\x07`], stdout: new PassThrough(), stderr: terminal }), 1);
  const shown = terminal.read().toString();
  assert.match(shown, /unknown command: bogus/);
  assert.doesNotMatch(shown, CONTROL);

  const pipe = new PassThrough();
  assert.equal(await main({ argv: [`bogus${ESC}[31m`], stdout: new PassThrough(), stderr: pipe }), 1);
  assert.match(pipe.read().toString(), /\x1b\[31m/);
});
