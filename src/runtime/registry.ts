import { antigravityRuntime } from "./antigravity.js";
import { claudeRuntime } from "./claude.js";
import { codexRuntime } from "./codex.js";
import { museRuntime } from "./muse.js";
import { opencodeRuntime } from "./opencode.js";
import { penguinRuntime } from "./penguin.js";
import type { AgentRuntime, RuntimeId } from "./agent.js";
import { runtimeExecutable } from "./rpc.js";

export const defaultRuntime = penguinRuntime;
export const runtimes: Record<RuntimeId, AgentRuntime> = {
  penguin: penguinRuntime, codex: codexRuntime, antigravity: antigravityRuntime, opencode: opencodeRuntime, claude: claudeRuntime,
  muse: museRuntime,
};

export function runtimeFor(value: unknown) {
  if (typeof value === "string" && Object.hasOwn(runtimes, value)) return runtimes[value as RuntimeId];
}

export async function runtimeDescriptors() {
  return Promise.all(Object.values(runtimes).map(async ({ id, label, command, searchDirectories, loginCommand, session, modelSource, mcp,
    steering, steeringMode, features }) => ({
    id, label, loginCommand, session, modelSource, mcp, steering, steeringMode, features,
    policies: ["read-only", "workspace-write", "full-access"],
    installed: !command || Boolean(await runtimeExecutable(command, searchDirectories)),
  })));
}
