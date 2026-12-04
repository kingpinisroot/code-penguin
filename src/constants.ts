// PENGUIN: filesystem locations used by the Penguin harness.
import os from "node:os";
import path from "node:path";

export const PENGUIN_HOME = path.join(os.homedir(), ".penguin");
export const SESSIONS_DIR = path.join(PENGUIN_HOME, "sessions");
export const CONFIG_FILE_NAME = "penguin.json";
export const MEMORY_FILE_NAME = "PENGUIN.md";
