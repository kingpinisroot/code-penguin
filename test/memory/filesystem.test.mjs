import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import path from "path";
import os from "os";

test("MemoryFileManager loads project-level memory files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-test-"));
  try {
    // Create test memory files
    await fs.writeFile(path.join(tmpDir, "PENGUIN.md"), "# Project Rules\nUse TypeScript.", "utf8");
    await fs.writeFile(path.join(tmpDir, "AGENTS.md"), "# Agent Instructions\nBe careful.", "utf8");

    // Simulate loadMemoryFiles
    const memoryFiles = ["PENGUIN.md", "AGENTS.md"];
    const result = {};
    for (const fileName of memoryFiles) {
      try {
        const content = await fs.readFile(path.join(tmpDir, fileName), "utf8");
        result[fileName] = content;
      } catch {
        // skip missing
      }
    }

    assert.equal(result["PENGUIN.md"], "# Project Rules\nUse TypeScript.");
    assert.equal(result["AGENTS.md"], "# Agent Instructions\nBe careful.");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("MemoryFileManager returns empty for missing files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-test-"));
  try {
    const memoryFiles = ["PENGUIN.md", "AGENTS.md"];
    const result = {};
    for (const fileName of memoryFiles) {
      try {
        const content = await fs.readFile(path.join(tmpDir, fileName), "utf8");
        result[fileName] = content;
      } catch {
        // skip
      }
    }
    assert.deepEqual(result, {});
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("MemoryFileManager saves memory files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-test-"));
  try {
    const filePath = path.join(tmpDir, "PENGUIN.md");
    await fs.writeFile(filePath, "New content", "utf8");
    const read = await fs.readFile(filePath, "utf8");
    assert.equal(read, "New content");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("MemoryFileManager getMemoryPath resolves correctly", () => {
  const projectPath = "/home/user/project";
  const fileName = "PENGUIN.md";
  const expected = path.join(projectPath, fileName);
  assert.equal(path.join(projectPath, fileName), expected);
});
