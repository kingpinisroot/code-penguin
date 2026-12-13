import { TOOL_REGISTRY } from "./types.js";

TOOL_REGISTRY.set("loadRule", {
  name: "loadRule",
  description: "Read an agent-requested project rule by its ID when its description is relevant to the task.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Rule ID from the system prompt." } },
    required: ["id"],
    additionalProperties: false,
  },
});
