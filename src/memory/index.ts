// PENGUIN: memory file conventions placeholder.
export const MEMORY_FILES = ["PENGUIN.md", "AGENTS.md"] as const;
export const MEMORY_DIRECTORY = ".penguin/memory";
/** Instruction files other agents use, read only in a folder that has neither PENGUIN.md nor AGENTS.md. */
export const FALLBACK_INSTRUCTION_FILES = ["CLAUDE.md", "GEMINI.md"] as const;
