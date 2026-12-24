import { $, button, choices, el, usageTable } from "./app-dom.js";
import { formatDuration } from "./chat-activity.js";
import { desktopModelName, formatModelName, modelPreference } from "../llm/model-names.js";
import { contextUsage, latestModel, responseIdentity } from "./model-usage.js";
import { displayText } from "./threads-ui.js";
import type { AppContext, EffortState, ReasoningStatus } from "./app-types.js";
import type { ProviderStatus } from "../llm/provider.js";
import type { RuntimeSelection } from "../runtime/agent.js";
import type { ChatTokenUsage, ContextUsage, ResponseModel, TokenCounts } from "./model-usage.js";
import type { ChoiceOption, ModelSelection, PendingHandoff, ReasoningMode, RuntimeId, SessionDetail } from "./renderer-types.js";

// The runtime and the model of the open chat: which ones are selected, their reasoning effort, and
// the context and tokens they used.

/** Attached files can state their size in bytes. */
type Sized = { path: string; size?: number };
interface ContextSnapshot {
  provider?: string;
  model?: string;
  latest: ResponseModel | null;
  matching: boolean;
  catalogWindow?: number;
  metadata?: ResponseModel | null;
  usage: ContextUsage | null;
}

// ---- Labels ---------------------------------------------------------------------

export const effortLabel = (mode: string) => ({ default: "Auto", none: "Off", on: "On", xhigh: "Extra High", max: "Max" } as Record<string, string | undefined>)[mode] ?? formatModelName(mode);

const toolPhases: Record<string, string | undefined> = {
  browserScreenshot: "Requesting a browser screenshot…",
  readFile: "Reading a file…", listFiles: "Listing files…", glob: "Finding files…", grep: "Searching files…",
  bash: "Running a command…", writeFile: "Writing a file…", editFile: "Editing a file…", applyPatch: "Applying changes…",
  conversationSearch: "Searching earlier conversations…",
  memorySearch: "Checking project memory…", memoryRead: "Reading project memory…", memoryWrite: "Saving to project memory…",
  task: "Starting a subagent…", delegate_task: "Starting a subagent…",
  orchestrator_capabilities: "Checking available agents and models…", request_secret: "Asking for a secret…", sourceList: "Listing sources…", sourceRead: "Reading a source…", loadSkill: "Loading a skill…",
};
export const toolPhase = (name: string) => toolPhases[name] ?? (name ? `Running ${name}…` : "Running a tool…");

export function toolArgsLabel({ toolName, target, bytes }: ProviderStatus) {
  let label;
  switch (toolName) {
    case "writeFile": label = `Writing ${target || "file"}`; break;
    case "editFile":
    case "applyPatch": label = `Editing ${target || "file"}`; break;
    case "readFile": label = `Reading ${target || "file"}`; break;
    case "bash": label = "Preparing command"; break;
    case "task":
    case "delegate_task": label = "Preparing subagent"; break;
    default: label = `Preparing ${toolName || "tool"}`;
  }
  if (!Number.isFinite(bytes) || bytes! <= 0) return label;
  const size = bytes! < 1024 ? `${bytes} B` : bytes! < 1024 * 1024
    ? `${(bytes! / 1024).toFixed(bytes! >= 10 * 1024 ? 0 : 1)} KB`
    : `${(bytes! / (1024 * 1024)).toFixed(1)} MB`;
  return `${label}… ${size}`;
}

export const formatTokens = new Intl.NumberFormat();
const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const tokenLabels: Array<[field: keyof TokenCounts, label: string]> = [["promptTokens", "Input"], ["completionTokens", "Output"], ["totalTokens", "Total"]];

export function tokenUsageTable(totals: ChatTokenUsage) {
  if (totals.availability === "unavailable") return usageTable([["Chat tokens", "Unavailable"]]);

  const table = el("table", undefined, "token-usage");
  table.createCaption().textContent = "Chat tokens";
  const head = table.createTHead().insertRow();
  for (const name of ["Source", ...tokenLabels.map(([, label]) => label)]) {
    const th = el("th", name);
    th.scope = "col";
    head.append(th);
  }
  const body = table.createTBody();
  for (const [key, name, description] of [
    ["reported", "Reported", "Returned by the provider"],
    ["estimated", "Estimated", "Counted locally"],
    ["legacy", "Legacy", "Historical totals from older runs"],
  ] as const) {
    const counts = totals[key] ?? {};
    if (!Object.keys(counts).length) continue;
    const row = body.insertRow();
    const source = el("th", name);
    source.scope = "row";
    source.title = description;
    source.append(el("small", description));
    row.append(source);
    for (const [field] of tokenLabels) {
      const cell = row.insertCell();
      cell.textContent = counts[field] === undefined ? "—" : formatTokens.format(counts[field]!);
      if (counts[field] === undefined) cell.setAttribute("aria-label", "Unavailable");
    }
  }
  return table;
}

type ModelsDeps = Pick<AppContext,
  "state" | "request" | "notice" | "modal" | "activeProject" | "permissionSave" | "chat" | "composer" | "runtimePicker" | "cockpit" |
  "renderer" | "mcp" | "threads" | "workbench" | "onboarding">;

export function mountAppModels(deps: ModelsDeps) {
  const { state, request, notice, modal, activeProject } = deps;

  // ---- Runtime and model ----------------------------------------------------------

  const runtimeNames: Record<string, string> = {};
  const handoffs = new Map<string, PendingHandoff>();
  const pendingHandoff = () => handoffs.get(state.session?.id as string);
  const activeRuntime = (): RuntimeId => pendingHandoff()?.runtime || state.session?.runtime || state.draftRuntime || "penguin";
  const runtimeInfo = () => state.runtimes?.find(({ id }) => id === activeRuntime());
  const vendorDrafts = new Map<string, RuntimeSelection>();
  const segmentStart = () => state.session?.runtimeSegments?.at(-1)?.startEventIndex ?? 0;
  const vendorKey = (key = deps.composer.composerKey()) => activeRuntime() + ":" + key + ":" + segmentStart();
  const catalogKey = () => JSON.stringify([activeRuntime(), activeProject()?.id, state.session?.id, segmentStart()]);
  const catalog = () => state.catalog?.key === catalogKey() ? state.catalog : undefined;
  const providerRuntime = () => runtimeInfo()?.modelSource === "provider";
  const sessionRuntime = () => runtimeInfo()?.modelSource === "session";

  const profiles = () => state.boot?.preferences.providers ?? [];
  function providerOptions(defaults = false): Array<[value: string, label: string]> {
    // Only saved provider profiles are real choices. The harness's CLI default
    // is not a desktop provider and must never appear as a selectable entry.
    return [["", defaults || profiles().length ? "Choose a provider" : "No provider configured"],
      ...profiles().map((p): [string, string] => [p.id, p.label])];
  }
  function displayResponseIdentity(metadata: ResponseModel) {
    const profile = profiles().find(({ id }) => id === (metadata.providerProfileId ?? metadata.providerId));
    const name = (id: string | undefined) => id ? desktopModelName(profile, id) : undefined;
    return responseIdentity({ ...metadata, actualModel: name(metadata.actualModel), requestedModel: name(metadata.requestedModel) });
  }
  function modelOptions(provider: string): Array<[value: string, label: string]> {
    const profile = profiles().find((item) => item.id === provider);
    return profile?.models.map((id) => [id, desktopModelName(profile, id)]) ??
      [["", "Provider default"]];
  }

  function savedChatModel(session: SessionDetail | null | undefined): ModelSelection | null {
    const saved = session?.settings?.model;
    if (saved !== undefined) return saved;
    // Legacy chats only recorded the requested model in their usage events.
    const latest = latestModel(session?.events?.slice(segmentStart()));
    if (!latest?.providerProfileId || !latest.requestedModel) return null;
    const profile = profiles().find(({ id }) => id === latest.providerProfileId);
    return profile?.models.includes(latest.requestedModel)
      ? { provider: profile.id, model: latest.requestedModel } : null;
  }

  function renderModel() {
    if (!state.boot) return;
    deps.runtimePicker.renderRuntime();
    deps.onboarding.renderChatEmptyState();
    deps.workbench.syncSideModel();
    const runtime = activeRuntime();
    const modes = providerRuntime() ? {} : deps.runtimePicker.vendorModes(deps.runtimePicker.vendorSelection()?.model!);
    $("fast-mark").toggleAttribute("hidden", !modes.fast);
    $("ultracode-mark").hidden = !modes.ultracode;
    if (!providerRuntime()) {
      const { selected, effort } = deps.runtimePicker.renderVendorSelection();
      const model = deps.runtimePicker.vendorSelection()?.model ||
        (!pendingHandoff() && latestModel(state.session?.events?.slice(segmentStart()), state.liveModel)?.requestedModel);
      $("provider-label").textContent = runtimeNames[runtime];
      $("model-label").textContent = selected?.name || (model ? formatModelName(model) : "Runtime default");
      $("runtime-logo").setAttribute("href", "#i-" + deps.runtimePicker.modelFamilyLogo((selected?.id || model) as string | undefined, selected?.name));
      const summary = $("model-picker").firstElementChild;
      summary.dataset.effort = selected?.efforts.length ? effortLabel(effort.value === "default"
        ? selected.defaultEffort ?? "default" : effort.value) : "";
      summary.title = runtimeNames[runtime] + " / " + $("model-label").textContent +
        (modes.fast ? " · Fast mode" : "") + (modes.ultracode ? " · Ultracode" : "");
      summary.setAttribute("aria-label", summary.title);
      renderContextUsage();
      deps.runtimePicker.renderModelPicker();
      deps.runtimePicker.syncDraft();
      return;
    }
    const chatModel = pendingHandoff()?.model ?? (state.session?.id ? savedChatModel(state.session) : state.draftModel);
    const defaults = state.boot.preferences.defaults;
    const providerId = chatModel?.provider ?? defaults?.provider;
    const profile = profiles().find(({ id }) => id === providerId) ?? profiles()[0];
    const modelId = (chatModel && profile?.id === chatModel.provider ? chatModel.model : undefined)
      ?? (profile?.id === defaults?.provider ? defaults?.model : undefined) ?? profile?.models[0] ?? "";
    if (profile) {
      $("provider").value = profile.id;
      choices($("model"), modelOptions(profile.id), modelId);
    }
    const retired = chatModel && profile?.id !== chatModel.provider;
    const provider = retired ? chatModel.provider : profile?.label || runtimeInfo()!.label;
    const model = retired ? chatModel.model : modelId ? desktopModelName(profile, modelId) : "Provider default";
    const displayId = retired ? chatModel.model : modelId;
    $("provider-label").textContent = provider === model ? "" : provider;
    $("model-label").textContent = model;
    if (deps.chat.currentView.restored && deps.chat.currentView.running) deps.cockpit.renderRunNote();
    $("runtime-logo").setAttribute("href", "#i-" + deps.runtimePicker.modelFamilyLogo(displayId, model));
    summaryEffort();
    const summary = $("model-picker").firstElementChild;
    summary.title = `${provider} / ${model}${displayId && displayId !== model ? ` (${displayId})` : ""}`;
    summary.setAttribute("aria-label", `Provider and model: ${provider} / ${model}`);
    renderContextUsage();
    deps.runtimePicker.renderModelPicker();
    void loadReasoning();
  }

  // ---- Reasoning effort -----------------------------------------------------------

  const effort: EffortState = { key: "", drafts: new Map(), data: null, error: "", fallback: "", generation: 0, saving: false, savePromise: Promise.resolve() };
  function reasoningPath() {
    const params = new URLSearchParams();
    const session = state.session;
    const projectId = session?.projectId ?? activeProject()?.id;
    if (session?.id && !pendingHandoff()) params.set("session", session.id);
    if (projectId) params.set("projectId", projectId);
    params.set("provider", $("provider").value);
    if ($("model").value) params.set("model", $("model").value);
    return `/api/reasoning?${params}`;
  }

  function syncReasoningControls(refreshModes = false) {
    const picker = $("reasoning-mode");
    picker.disabled = state.busy || Boolean(state.operation) || Boolean(deps.permissionSave) || effort.saving || !effort.data || effort.data.modes.length === 1;
    const quick = $("resume-reasoning");
    if (quick) {
      quick.disabled = picker.disabled;
      quick.hidden = !(providerRuntime() && effort.data?.modes.length! > 1);
      if (refreshModes && !quick.hidden) choices(quick, effort.data!.modes.map((mode): ChoiceOption => [mode, effortLabel(mode)]), picker.value);
    }
    $("effort-choices")?.setAttribute("aria-busy", String(effort.saving || (!effort.data && !effort.error)));
    deps.mcp.atelier.syncChat();
  }

  function renderReasoning() {
    const data = effort.data;
    const draft = effort.drafts.get(deps.composer.composerKey());
    choices($("reasoning-mode"), (data?.modes ?? ["default"]).map((mode): ChoiceOption => [mode, effortLabel(mode)]),
      data?.modes.includes(draft!) ? draft : data?.effective);
    const status = $("reasoning-status");
    const thinking = data?.control === "thinking.type" && data.modes.length > 1;
    status.textContent = effort.error || effort.fallback || (!data ? "Checking effort options…" :
      thinking ? "Thinking can be switched On or Off for this model." +
        (data.reasoningSource === "manual" ? " Manually configured, unverified by the provider."
          : data.reasoningSource === "heuristic" ? " Inferred from the model name." : "") :
      data.reasoningSource === "manual" ? "Effort levels are manually configured, not verified by the provider." :
      data.reasoningSource === "heuristic" && data.modes.length > 1 ? "Effort levels are inferred from the model name, not verified." :
      data.modes.length > 1 ? "" : data.reasoningSupported === false ? "This model reports no reasoning support." :
      data.reasoningSupported ? "This model manages its own reasoning." : "The provider does not report reasoning options for this model. You can set them in Settings · Models.");
    status.hidden = !status.textContent;
    syncReasoningControls(true);
    summaryEffort();
    renderContextUsage();
    deps.runtimePicker.renderModelPicker();
    deps.mcp.atelier.renderChat();
  }

  function summaryEffort() {
    // External runtimes set their own effort label in renderModel; do not
    // overwrite it with the Penguin reasoning selection.
    if (!providerRuntime()) return;
    const mode = $("reasoning-mode").value;
    $("model-picker").firstElementChild.dataset.effort = effort.data?.modes.length! > 1 ? effortLabel(mode) : "";
  }

  async function loadReasoning(retry = false) {
    if (!state.boot || !activeProject()) return;
    const path = reasoningPath();
    const key = `${path}:${JSON.stringify(state.session?.settings ?? {})}`;
    if (key === effort.key && !retry) return;
    const generation = ++effort.generation;
    const draftKey = deps.composer.composerKey();
    Object.assign(effort, { key, data: null, error: "", fallback: "" });
    renderReasoning();
    deps.runtimePicker.syncDraft();
    try {
      const data = await request<ReasoningStatus>(path);
      if (generation !== effort.generation) return;
      effort.data = data;
      const selected = effort.drafts.get(draftKey) ?? data.selected;
      if (!data.modes.includes(selected)) {
        effort.fallback = `${effortLabel(selected)} is unavailable for this model. Switched to Auto.`;
        effort.drafts.set(draftKey, "default");
      }
    } catch (error) {
      if (generation !== effort.generation) return;
      effort.error = `Could not check effort options. Using Auto. ${(error as Error).message}`;
    }
    renderReasoning();
    deps.runtimePicker.syncDraft();
  }

  async function changeReasoning() {
    const chosen = $("reasoning-mode").value as ReasoningMode;
    if (!effort.data?.modes.includes(chosen) || state.busy || state.operation || effort.saving || deps.permissionSave) return;
    const session = state.session;
    effort.fallback = "";
    if (!session?.id || pendingHandoff()) {
      effort.drafts.set(deps.composer.composerKey(), chosen);
      renderReasoning();
      return;
    }
    const path = reasoningPath();
    effort.saving = true;
    const save = (async () => {
      try {
        const data = await request<ReasoningStatus>(path, "PATCH", { reasoning: chosen });
        effort.drafts.delete(session.id);
        if (state.session?.id === session.id && reasoningPath() === path) {
          state.session.settings = { ...state.session.settings, reasoning: data.selected };
          await loadReasoning(true);
        }
      } catch (error) {
        notice((error as Error).message);
        renderReasoning();
      } finally {
        effort.saving = false;
        deps.runtimePicker.syncControls();
      }
    })();
    effort.savePromise = save;
    deps.runtimePicker.syncControls();
    await save;
  }

  // ---- Context and usage ----------------------------------------------------------

  function contextSnapshot(): ContextSnapshot {
    const runtime = activeRuntime();
    const latest = latestModel(state.session?.events?.slice(segmentStart()), state.liveModel);
    if (runtimeInfo()?.session === "vendor") {
      const selection = deps.runtimePicker.vendorSelection()?.model;
      const matching = latest?.providerId === runtime && (!selection || latest.requestedModel === selection);
      return { provider: runtimeNames[runtime], model: matching ? latest.requestedModel : selection, latest,
        matching, usage: matching ? contextUsage(latest) : null };
    }
    const configured = state.session?.settings?.model;
    const provider = configured?.provider || $("provider").value || effort.data?.provider;
    const model = configured?.model || $("model").value || effort.data?.model;
    const matching = Boolean(model) && latest?.requestedModel === model &&
      (latest?.providerProfileId ?? latest?.providerId) === provider;
    const profile = profiles().find(({ id }) => id === provider);
    const preference = modelPreference(profile, model!);
    const catalogWindow = preference?.discovered?.contextWindow ?? preference?.contextWindow;
    const metadata = matching ? { ...latest, contextWindow: latest!.contextWindow ??
      (!latest!.actualModel || latest!.actualModel === model ? catalogWindow : undefined) } : null;
    return { provider, model, latest, matching, catalogWindow, metadata, usage: contextUsage(metadata) };
  }

  function projectContext(snapshot = contextSnapshot()) {
    const { usage, catalogWindow } = snapshot;
    const limit = usage?.window ?? catalogWindow;
    const files = deps.composer.pendingAttachments();
    const extra = Math.ceil($("prompt").value.length / 4) + files.reduce((total, file) =>
      total + ((file as Sized).size ? Math.ceil((file as Sized).size! / 4) : file.kind === "folder" ? 2000 : 500), 0) +
      deps.composer.attachedSkills(deps.composer.pendingContext()).length * 500;
    const fraction = limit ? ((usage?.tokens ?? 0) + extra) / limit : 0;
    const indicator = $("context-indicator");
    indicator.dataset.pressure = fraction >= .95 ? "critical" : fraction >= .8 ? "high" : fraction >= .6 ? "medium" : "low";
    indicator.style.setProperty("--context-projected", Math.min(1, fraction) * 100 + "%");
    const label = $("context-projection");
    // A short draft does not move a large context. Say nothing until it does.
    const grows = !limit || Math.round(fraction * 100) > Math.round((usage?.tokens ?? 0) / limit * 100);
    label.textContent = extra && grows ? " → ~" + (limit ? Math.ceil(fraction * 100) + "%" : formatTokens.format(extra) + " draft tokens") : "";
    label.title = "Estimated from draft characters and attachment sizes. Unknown sizes use a rough allowance.";
    return extra;
  }

  function renderContextUsage() {
    if (!state.boot) return;
    const snapshot = contextSnapshot();
    const { matching, latest, catalogWindow, usage } = snapshot;
    const describe = (format: (value: number) => string) => usage ? `${usage.source === "estimated" ? "~" : ""}${Math.round(usage.utilization * 100)}% · ${format(usage.tokens)} / ${format(usage.window)}`
      : matching && Number.isFinite(latest!.contextTokens) ? `${format(latest!.contextTokens!)} tokens · limit not configured`
      : catalogWindow ? `Context limit ${format(catalogWindow)}` : "Context unavailable";
    const label = describe(formatTokens.format);
    deps.workbench.activity.context(usage ?? contextUsage(latest));
    const indicator = $("context-indicator");
    $("context-label").textContent = describe(compactTokens.format);
    $("context-label").title = label;
    $("settings-context").textContent = "Current chat · " + label;
    indicator.title = usage ? `Last request context (${usage.source}): ${label}` : label;
    indicator.setAttribute("aria-label", indicator.title);
    indicator.style.setProperty("--context-progress", usage ? `${Math.min(1, usage.utilization) * 100}%` : "0%");
    $("settings-context").parentElement!.style.setProperty("--context-progress", indicator.style.getPropertyValue("--context-progress"));
    indicator.disabled = false;
    projectContext(snapshot);
  }

  function showContext() {
    const { provider, model, matching, latest, catalogWindow, usage } = contextSnapshot();
    const count = matching && Number.isFinite(latest!.contextTokens) ? latest!.contextTokens! : undefined;
    const source = usage?.source ?? (matching ? latest!.contextTokensSource : undefined);
    const rows: Array<[label: string, value: string]> = [
      ["Provider", provider || "Not selected"],
      ["Model", model || "Not selected"],
      ["Last request context", count !== undefined ? `${formatTokens.format(count)} tokens`
        : matching ? "Count unavailable" : "No request for this model yet"],
      ["Draft estimate", "~" + formatTokens.format(projectContext()) + " additional tokens"],
      ["Context limit", usage ? formatTokens.format(usage.window)
        : catalogWindow ? formatTokens.format(catalogWindow) : "Not configured"],
      ["Utilization", usage ? `${Math.round(usage.utilization * 100)}%` : "Unavailable"],
      ["Remaining budget", usage ? `${formatTokens.format(Math.max(0, usage.window - usage.tokens))} tokens` : "Unavailable"],
      ["Usage source", source === "reported" ? "Reported by the provider or runtime" :
        source === "estimated" ? "Local estimate" : "Unavailable"],
      ["Context limit source", matching && latest!.contextWindow ? "Last response metadata" :
        catalogWindow ? "Model configuration or catalog" : "Unavailable"],
    ];
    const ring = el("div", undefined, "context-detail-ring");
    ring.style.setProperty("--context-progress", usage ? `${Math.min(1, usage.utilization) * 100}%` : "0%");
    const fields: HTMLElement[] = [el("div", undefined, "context-detail"), ring, usageTable(rows)];
    fields.push(button("View chat usage", () => {
      $("dialog").close();
      showUsage();
    }, "quiet-button"));
    fields.push(button("Subscription limits", () => showUsage(true), "quiet-button"));
    fields.push(button("Preview workspace context", deps.threads.context, "quiet-button"));
    modal("Context usage", "Done", () => {}, fields);
    $("cancel").hidden = true;
  }

  function showUsage(openLimits = false) {
    const events = deps.renderer.transcript(state.session?.events);
    const usage = usageTable([["Messages", events.length], ["Tool calls", events.filter((item) => item.role === "tool").length]]);
    $("model-picker").open = false;
    $("chat-actions").open = false;
    const { metadata, usage: context } = contextSnapshot();
    const details = [];
    if (metadata) details.push(el("p", `Last response used ${displayText(displayResponseIdentity(metadata))}`));
    if (context) {
      const meter = el("progress");
      meter.max = context.window;
      meter.value = context.tokens;
      meter.ariaLabel = "Last request context";
      details.push(el("p", `${formatTokens.format(context.tokens)} / ${formatTokens.format(context.window)} context tokens (${context.source})`, "muted"), meter);
    }
    if (metadata?.durationMs !== undefined) details.push(el("p",
      `Run took ${formatDuration(metadata.durationMs)}${metadata.firstTokenMs !== undefined ? ` · first token after ${formatDuration(metadata.firstTokenMs)}` : ""}`, "muted"));
    const timing = metadata?.runTiming;
    if (timing && [timing.providerMs, timing.toolMs, timing.sandboxSetupMs].every(Number.isFinite)) {
      details.push(usageTable([
        ["Model requests", formatDuration(timing.providerMs)],
        ["Tool calls", formatDuration(timing.toolMs)],
        ["Sandbox setup", formatDuration(timing.sandboxSetupMs)],
      ]), el("small", "Cumulative times can overlap. Tool calls include their sandbox setup and approval waits.", "muted"));
    }
    deps.threads.usage(state.session?.id, [usage, ...details], openLimits);
  }

  return {
    runtimeNames, handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts, segmentStart, vendorKey, catalogKey, catalog,
    providerRuntime, sessionRuntime, profiles, providerOptions, displayResponseIdentity, modelOptions, savedChatModel, renderModel, effort,
    syncReasoningControls, changeReasoning, projectContext, showContext, showUsage,
  };
}
