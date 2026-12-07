export const REASONING_MODES = ["default", "low", "medium", "high"] as const;
export type ReasoningMode = typeof REASONING_MODES[number];

export function isReasoningMode(value: unknown): value is ReasoningMode {
  return REASONING_MODES.some((mode) => mode === value);
}

export function reasoningCapabilities(provider: string, model: string) {
  const control = provider === "openai" && /^(?:o3(?:-mini)?|o4-mini|gpt-5(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
    ? "reasoning_effort"
    : provider === "anthropic" && /^claude-(?:opus|sonnet)-4-6(?:-\d{8})?$/.test(model)
      ? "output_config.effort"
      : null;
  return { control, modes: control ? REASONING_MODES : ["default"] as const };
}

export function reasoningEffort(provider: string, model: string, requested?: ReasoningMode) {
  if (!requested || requested === "default") return undefined;
  return reasoningCapabilities(provider, model).modes.some((mode) => mode === requested) ? requested : undefined;
}

export function reasoningStatus(provider: string, model: string, selected: ReasoningMode = "default") {
  const capability = reasoningCapabilities(provider, model);
  return { ...capability, selected, effective: capability.modes.some((mode) => mode === selected) ? selected : "default" };
}
