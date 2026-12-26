import { mountModelData } from "./settings-models-data.js";
import { mountModelDetails } from "./settings-models-details.js";
import { mountModelLists } from "./settings-models-lists.js";
import { mountModelPage } from "./settings-models-page.js";
import { DEFAULT_ACCENT } from "./theme.js";
import type { ModelAtelierDeps } from "./settings-models-data.js";

export type { CurrentChat, ModelAtelierDeps, SettingsUi } from "./settings-models-data.js";

// Values a fresh profile starts with. Resetting writes them through the live
// controls, so the same validation and save path applies.
export const defaults = {
  "interface.light-theme": "", "interface.dark-theme": "", "interface.theme": "system", "interface.accent": DEFAULT_ACCENT, "interface.system-color": "penguin", "interface.density": "normal",
  "chat-input.enter-to-send": "true", "chat-input.during-run": "queue", "chat-input.queue-after-run": true,
  "chat-input.escape-interrupt": false,
  "voice.language": "", "voice.device": "auto", "voice.unload-after": "5", "voice.trim-silence": true, "voice.remove-fillers": true,
  "voice.cleanup": false, "voice.dictionary": "", "voice.project-dictionary": "",
  "background.tray": false, "background.login": false,
  "notifications.message-duration": "normal",
  "notifications.approvals": true, "notifications.finished-runs": true, "notifications.approval-sound": true,
  "models.max-turns": "", "models.auto-continue": "0",
  "models.utility-provider": "", "models.utility-model": "", "models.utility-auto-title": true, "models.utility-handoff-summary": true,
  "agent.autonomy": "50", "agent.max-concurrent-delegates": "4", "agent.communication": "adaptive", "agent.always-plan": false, "agent.plan-complex": true,
  "agent.clarify-early": true, "agent.implement-after-confirmation": true, "agent.confirm-approach": true,
  "prompt.system-prompt": "standard", "prompt.custom-instructions": "", "prompt.workflow-instructions": "",
  "workspace.project-instructions": "", "workspace.load-instruction-files": true,
};

/**
 * Models & Providers: default, spec cards, reasoning, prices and fallback order.
 * The server resolves every value in `modelDetails`; this view never guesses one.
 *
 * Each part receives the parts below it and imports only from those. The data and the lists
 * redraw the page above them through the function passed in here.
 */
export function mountModelAtelier(deps: ModelAtelierDeps) {
  const render = (): void => page.render();
  const data = mountModelData(deps, render);
  const details = mountModelDetails(deps, data);
  const lists = mountModelLists(deps, data, details, render);
  const page = mountModelPage(deps, data, details, lists);
  return page;
}
