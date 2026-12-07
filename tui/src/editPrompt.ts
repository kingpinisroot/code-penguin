import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliRenderer } from "@opentui/core";

export async function editPrompt(renderer: CliRenderer, draft: string): Promise<string> {
  const editor = process.env.VISUAL || process.env.EDITOR;
  if (!editor) throw new Error("Set VISUAL or EDITOR before launching the TUI to use /editor.");
  const folder = await mkdtemp(join(tmpdir(), "penguin-prompt-"));
  const file = join(folder, "prompt.md");
  try {
    await writeFile(file, draft, { mode: 0o600 });
    await renderer.suspend();
    try {
      // The command comes from the user's editor preference. The filename is a separate argument.
      const child = Bun.spawn(["sh", "-c", 'exec ' + editor + ' "$1"', "penguin-editor", file], {
        stdin: "inherit", stdout: "inherit", stderr: "inherit",
      });
      if (await child.exited !== 0) throw new Error("The editor exited unsuccessfully. The draft was kept.");
      const text = await readFile(file, "utf8");
      if (Buffer.byteLength(text) > 48_000) throw new Error("The edited prompt exceeds 48 KiB. Shorten it and try again.");
      return text;
    } finally { await renderer.resume(); }
  } finally { await rm(folder, { force: true, recursive: true }); }
}
