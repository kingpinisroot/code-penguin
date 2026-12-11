export const REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = typeof REASONING_LEVELS[number];
export const REASONING_MODES = ["default", ...REASONING_LEVELS] as const;
export type ReasoningMode = typeof REASONING_MODES[number];
export type ReasoningControl = "reasoning_effort" | "reasoning.effort" | "output_config.effort";

export interface ReasoningOptions {
  control: ReasoningControl;
  levels: ReasoningLevel[];
  reasoningSupported?: boolean;
  levelsUnknown?: boolean;
}

export function isReasoningMode(value: unknown): value is ReasoningMode {
  return REASONING_MODES.some((mode) => mode === value);
}

export function reasoningLevels(control: ReasoningControl): ReasoningLevel[] {
  return REASONING_LEVELS.filter((level) =>
    control === "output_config.effort" ? level !== "none" && level !== "minimal" : true);
}

export function reasoningCapabilities(provider: string, model: string, options?: ReasoningOptions) {
  const controls = provider === "anthropic"
    ? ["output_config.effort"] : ["reasoning_effort", "reasoning.effort"];
  if (options && !options.levelsUnknown && controls.includes(options.control)) {
    const modes = reasoningLevels(options.control).filter((level) => options.levels.includes(level));
    return { control: modes.length ? options.control : null, modes: ["default", ...modes] as ReasoningMode[],
      reasoningSupported: options.reasoningSupported ?? (modes.length ? true : undefined) };
  }
  const control = provider === "openai" && /^(?:o3(?:-mini)?|o4-mini|gpt-5(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
    ? "reasoning_effort"
    : provider === "anthropic" && /^claude-(?:opus|sonnet)-4-6(?:-\d{8})?$/.test(model)
      ? "output_config.effort" : null;
  const modes: ReasoningMode[] = control ? ["default", "low", "medium", "high"] : ["default"];
  if (control === "output_config.effort") modes.push("max");
  if (control === "reasoning_effort" && model.startsWith("gpt-5")) modes.splice(1, 0, "minimal");
  return { control, modes, reasoningSupported: control ? true : options?.reasoningSupported };
}

export function reasoningSetting(provider: string, model: string, requested?: ReasoningMode,
  options?: ReasoningOptions, requireEffort = false) {
  if (!requested || requested === "default") return;
  const { control, modes } = reasoningCapabilities(provider, model, options);
  if (control && modes.includes(requested)) return { control, effort: requested };
  if (requireEffort) throw new Error(`The selected model ${model} does not support ${requested} reasoning effort.`);
}

export function reasoningStatus(provider: string, model: string, selected: ReasoningMode = "default", options?: ReasoningOptions) {
  const capability = reasoningCapabilities(provider, model, options);
  return { ...capability, selected, effective: capability.modes.includes(selected) ? selected : "default" };
}
