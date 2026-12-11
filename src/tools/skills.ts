import type { RuntimeSkill } from "../runtime/prompt.js";
import { TOOL_REGISTRY } from "./types.js";

TOOL_REGISTRY.set("loadSkill", {
  name: "loadSkill",
  description: "Read a discovered skill’s instructions by its catalog ID.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Skill ID from the system prompt." } },
    required: ["id"],
    additionalProperties: false,
  },
});

export function loadSkill(args: unknown, skills: RuntimeSkill[] = []) {
  const id = args && typeof args === "object" && (args as { id?: unknown }).id;
  const skill = skills.find((item) => item.id === id && item.sourcePath && item.allowImplicit);
  if (!skill) throw new Error("Choose an available skill ID from the catalog.");
  return { name: skill.name, path: skill.sourcePath, instructions: skill.instructions };
}
