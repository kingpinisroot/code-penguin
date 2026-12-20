/** `on` is the switch level of models whose thinking is only toggled, never graded. */
export const REASONING_LEVELS = ["none", "on", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = typeof REASONING_LEVELS[number];
export const REASONING_MODES = ["default", ...REASONING_LEVELS] as const;
export type ReasoningMode = typeof REASONING_MODES[number];
export type ReasoningControl = "reasoning_effort" | "reasoning.effort" | "output_config.effort" | "thinking.type";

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
  if (control === "thinking.type") return ["none", "on"];
  if (control === "output_config.effort") return ["low", "medium", "high", "xhigh", "max"];
  return ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
}

const OPENAI_EFFORT_MODEL = /^(?:o3(?:-mini)?|o4-mini|gpt-5(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/;
const OPENAI_NONE_EFFORT_MODEL = /^(?:gpt-5\.[1-9]\d*|gpt-6(?:\.\d+)?)(?:-\d{4}-\d{2}-\d{2})?$/;
const ANTHROPIC_EFFORT_MODEL = /^claude-(?:opus|sonnet)-(?:4-[6-9]|[5-9](?:-\d+)?)(?:-\d{8})?$/;

/** DeepSeek's own API: thinking is on by default, graded, and `none` switches it off. */
const DEEPSEEK_REASONING: ReasoningOptions = { control: "reasoning_effort", levels: ["none", "low", "high", "max"], reasoningSupported: true };

/**
 * Reasoning options from the API documentation of a provider whose model list
 * leaves them out. Keyed by host: the same model behind a gateway may ignore
 * or reject them. Aliases that run as another level are left out.
 * https://api-docs.deepseek.com/guides/thinking_mode
 * https://docs.subq.ai/endpoints/chat-completions-api/
 */
export function documentedReasoning(baseUrl: string, model: string): ReasoningOptions | undefined {
  let host: string;
  let pathname: string;
  try { ({ hostname: host, pathname } = new URL(baseUrl)); } catch { return undefined; }
  if (host === "api.deepseek.com") {
    return /^\/anthropic(?:\/|$)/.test(pathname)
      ? { control: "output_config.effort", levels: ["low", "high", "max"], reasoningSupported: true } : DEEPSEEK_REASONING;
  }
  // Savant always reasons: `none` is refused with a 400.
  if (host === "api.subq.ai" && /^subq-savant(?:-|$)/.test(model)) {
    return { control: "reasoning_effort", levels: ["low", "high", "max"], reasoningSupported: true };
  }
  return undefined;
}

export function reasoningCapabilities(provider: string, model: string, options?: ReasoningOptions) {
  const controls: ReasoningControl[] = provider === "anthropic"
    ? ["output_config.effort"] : ["reasoning_effort", "reasoning.effort", "thinking.type"];
  if (options && !options.levelsUnknown && controls.includes(options.control)) {
    const modes = reasoningLevels(options.control).filter((level) => options.levels.includes(level));
    return { control: modes.length ? options.control : null, modes: ["default", ...modes] as ReasoningMode[],
      reasoningSupported: options.reasoningSupported ?? (modes.length ? true : undefined) };
  }
  if (provider === "openai" && OPENAI_NONE_EFFORT_MODEL.test(model)) {
    return { control: "reasoning_effort" as ReasoningControl,
      modes: ["default", "none", "low", "medium", "high", "xhigh"] as ReasoningMode[], reasoningSupported: true };
  }
  if (provider === "deepseek") {
    return { control: DEEPSEEK_REASONING.control, modes: ["default", ...DEEPSEEK_REASONING.levels] as ReasoningMode[], reasoningSupported: true };
  }
  const control: ReasoningControl | null = provider === "openai" && OPENAI_EFFORT_MODEL.test(model)
    ? "reasoning_effort"
    : provider === "anthropic" && ANTHROPIC_EFFORT_MODEL.test(model)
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
