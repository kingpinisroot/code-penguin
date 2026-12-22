import { keymap, shortcut, ariaShortcut, matchesKey, layoutCommands, destinationOf } from "./commands.js";
import { draftPreview, linkify } from "./chat-links.js";
import { mountChatFind } from "./chat-find.js";
import { mountSkills } from "./skills-ui.js";
import { mountTurnRail } from "./turn-rail.js";
import { mountDictation } from "./dictation-ui.js";
import { conversationTurns, retainedTurns, toolOutcome, screenshotInfo } from "./chat-turns.js";
import { activityDisclosures, activityIcons, addActivityTime, ansiOutput, appendActivity, appendReasoning, backgroundDelivery, conversationActivity, elapsedTime, formatDuration, helperActivity, helperDetail, helperState, helperStatus, openActivity, placeDocument, presentTense, refreshActivity, responseDiff, settleActivity, sourceLink, startActivity, testSummary, toolLifecycle, updateActivityTimers } from "./chat-activity.js";
import { responseVariants } from "../sessions/variants.js";
import { guidanceQueue } from "./chat-guidance.js";
import { marked } from "marked";
import hljs from "highlight.js/lib/common";
import { mountThreads, displayText } from "./threads-ui.js";
import { mountWorkbench } from "./workbench-ui.js";
import { desktopModelName, formatModelName, modelPreference } from "../llm/model-names.js";
import { reasoningLevels } from "../llm/reasoning.js";
import { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";
import { latestModel, contextUsage, responseIdentity } from "./model-usage.js";
import { mountAppearance } from "./appearance.js";
import { mountCatalog, mountModelAtelier, mountSettings } from "./settings-ui.js";

const $ = (id) => document.getElementById(id);

document.addEventListener("scroll", ({ target }) => {
  if (target instanceof Element) target.classList.add("scrolling");
}, true);
document.addEventListener("scrollend", ({ target }) => {
  if (target instanceof Element) target.classList.remove("scrolling");
}, true);

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
const pluginIconPattern = /^\/(?:plugin-logos\/[a-z0-9-]+\.svg|api\/(?:plugins\/(?:claude-local\/)?|skills\/[a-z0-9-]+\/)icon\?[a-zA-Z0-9_%&=.+-]+)$/;
const pendingIcons = new Map();

function prependPluginIcon(parent, url, cls, fallback = "plugin") {
  if (typeof url !== "string" || !pluginIconPattern.test(url)) return;
  const image = el("img", undefined, cls);
  image.alt = "";
  if (fallback === "skills") image.classList.add("skill-art");
  image.onerror = () => {
    const replacement = icon(fallback);
    replacement.classList.add(cls);
    image.replaceWith(replacement);
  };
  parent.prepend(image);
  if (url.startsWith("/plugin-logos/")) {
    image.src = url;
    return;
  }
  // Protected icons need the desktop request header. Share simultaneous reads
  // (e.g. helpers with a common logo) and revoke each blob URL after decoding.
  if (!pendingIcons.has(url)) {
    pendingIcons.set(url, request(url, "GET", undefined, true).then(response => response.blob())
      .finally(() => pendingIcons.delete(url)));
  }
  pendingIcons.get(url).then(blob => {
    if (image.isConnected) showBlobImage(image, blob);
  }, image.onerror);
}

const agentColors = new Set(["yellow", "blue", "green", "red", "orange", "purple", "cyan", "pink", "magenta", "gray", "grey"]);

const tokenFromUrl = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(tokenFromUrl)) {
  sessionStorage.setItem("penguin-token", tokenFromUrl);
  history.replaceState(null, "", location.pathname);
}
const token = sessionStorage.getItem("penguin-token") ?? "";
const state = {
  boot: null, sessions: [], session: null, view: "chat", busy: false, operation: false, steer: false, tracking: 0, stopDeleting: null,
  draftModel: null, agents: new Map(), agentHistory: [],
  permissionConfirmedFullAccess: false,
  contextDrafts: new Map(), drafts: new Map(), picking: false, liveModel: null,
  commands: [], commandsKey: "", commandsLoading: false, commandsPending: "",
};
const modeOptions = [["default", "Default approvals"], ["plan", "Plan only"], ["accept-edits", "Accept edits"], ["bypass", "Bypass approvals"]];
const renderer = new marked.Renderer();
const escapeText = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
renderer.html = ({ text }) => escapeText(text);
renderer.image = ({ text }) => escapeText(text);

function el(tag, text, cls) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (cls) item.className = cls;
  return item;
}

function button(label, action, cls) {
  const item = el("button", label, cls);
  item.type = "button";
  item.onclick = action;
  return item;
}

// One visual vocabulary for loading, empty and error states across every view.
function statePanel(stateName, title, text, actionLabel, onAction, options = {}) {
  const panel = el("div", undefined, "state-panel");
  panel.dataset.state = stateName;
  if (options.id) panel.id = options.id;
  if (stateName === "loading") {
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-busy", "true");
  }
  if (stateName === "error") panel.setAttribute("role", "alert");
  const copy = el("div", undefined, "state-copy");
  if (title) copy.append(el("strong", title, "state-title"));
  if (text) copy.append(el("p", text, "state-text"));
  panel.append(copy);
  if (actionLabel && onAction) {
    const action = button(actionLabel, onAction, (stateName === "empty" ? "primary " : "") + "state-action");
    if (options.disabled) {
      action.disabled = true;
      if (options.disabledTitle) {
        action.title = options.disabledTitle;
        action.setAttribute("aria-description", options.disabledTitle);
      }
    }
    panel.append(action);
  }
  return panel;
}

function pretty(value) {
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

async function request(path, method = "GET", data, raw = false, signal) {
  const session = sessionInProject(activeProject())?.id;
  if (session && /^\/api\/(workspace|git|workbench|search|review|preview)(?:[/?]|$)/.test(path)) {
    if (method === "GET") {
      const url = new URL(path, location.origin);
      if (!url.searchParams.has("session")) url.searchParams.set("session", session);
      path = url.pathname + url.search;
    } else data = { session, ...data };
  }
  return sendRequest(path, method, data, raw, signal);
}

async function sendRequest(path, method = "GET", data, raw = false, signal) {
  const headers = { "X-Penguin-Token": token };
  if (data !== undefined) headers["Content-Type"] = "application/json";
  const body = data === undefined ? undefined : JSON.stringify(data);
  // Settings flushed while the window closes must outlive the page. Browsers cap such bodies at 64 KB.
  const keepalive = method === "PUT" && path.startsWith("/api/view-state?") ||
    method !== "GET" && /^\/api\/(preferences|runtime\/settings)\b/.test(path) && (body?.length ?? 0) < 16_000;
  const response = await fetch(path, { method, headers, signal, keepalive, body });
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const error = new Error(failure.error ?? reasonLabels[failure.entry?.reason] ?? `Request failed (${response.status})`);
    throw Object.assign(error, { code: failure.code, details: failure.details, status: response.status });
  }
  if (raw) return response;
  const result = await response.json();
  if (method !== "GET") void markNextRun(result);
  return result;
}

const chatFind = mountChatFind($("chat-find"), $("scroll"));
const previewLinks = draftPreview($("draft-links"), icon);
function shortcutLists() {
  const list = el("div", undefined, "shortcut-list");
  const chatList = el("div", undefined, "shortcut-list");
  const composerList = el("div", undefined, "shortcut-list composer-shortcuts");
  const composerKeys = ["history", "cycle", "older", "newer", "dictate", "stash", "interrupt"];
  for (const [key, [, label]] of Object.entries(keymap)) {
    if (key === "send" && !state.boot?.defaults.enterToSend) continue;
    const text = key === "alternate" && !state.boot?.defaults.enterToSend ? keymap.send[1] : label;
    (["detail", "find"].includes(key) ? chatList : composerKeys.includes(key) ? composerList : list).append(el("kbd", shortcut(key)), el("span", text));
  }
  return [list, el("strong", "In chat"), chatList, el("strong", "In the composer"), composerList];
}

function showShortcuts() {
  modal("Keyboard shortcuts", "Done", () => {}, shortcutLists(), "Run shortcuts depend on the active runtime and chat settings.");
  $("cancel").hidden = true;
}

function refreshShortcutHints() {
  for (const [key, [, label, id]] of Object.entries(keymap)) {
    if (!id) continue;
    const control = $(id);
    control.setAttribute("aria-keyshortcuts", ariaShortcut(key));
    control.title = (key === "escape" ? control.ariaLabel : label) + " (" + shortcut(key) + ")";
    const hint = control.querySelector("kbd") ?? control.closest(".chat-search")?.querySelector("kbd");
    if (hint) hint.textContent = shortcut(key);
  }
  const commit = document.querySelector(".wb-git-actions .primary");
  if (commit) {
    commit.title = keymap.commit[1] + " (" + shortcut("commit") + ")";
    commit.setAttribute("aria-keyshortcuts", ariaShortcut("commit"));
  }
  $("permission-picker").firstElementChild.setAttribute("aria-keyshortcuts", ariaShortcut("cycle"));
  $("command-open").title = "Command palette (" + shortcut("search") + ")";
  $("shortcuts-open").textContent = shortcut("shortcuts");
  $("shortcuts-open").onclick = showShortcuts;
  $("sidebar").querySelector('[data-view="settings"]').setAttribute("aria-keyshortcuts", ariaShortcut("settings"));
}
const defaultKeys = Object.fromEntries(Object.entries(keymap).map(([key, spec]) => [key, spec[0]]));
const fixedKeys = new Set(["send", "newline", "older", "newer", "escape"]);
let shortcutBindings = {};
function renderBindings(bindings) {
  const host = $("settings-shortcuts");
  const status = $("shortcut-status");
  host.replaceChildren();
  for (const [key, spec] of Object.entries(keymap)) {
    spec[0] = fixedKeys.has(key) ? defaultKeys[key] : bindings[key] ?? defaultKeys[key];
  }
  refreshShortcutHints();
  async function persist(changes) {
    host.inert = true;
    $("reset-shortcuts").disabled = true;
    try {
      const next = { ...bindings, ...changes };
      for (const key of Object.keys(next)) {
        if (fixedKeys.has(key) || next[key] === null) delete next[key];
      }
      const result = await request("/api/shortcuts", "PUT", { bindings: next });
      shortcutBindings = result.bindings;
      renderBindings(shortcutBindings);
      syncDraft();
      status.textContent = "Saved";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      host.inert = false;
      $("reset-shortcuts").disabled = false;
    }
  }
  $("reset-shortcuts").onclick = () => persist(Object.fromEntries(Object.keys(keymap)
    .filter(key => !fixedKeys.has(key)).map(key => [key, null])));
  for (const [key, [binding, label]] of Object.entries(keymap)) {
    const row = el("div", undefined, "binding-row");
    row.dataset.command = key;
    row.append(el("span", label));
    if (fixedKeys.has(key)) row.append(el("kbd", shortcut(key)), el("small", "Fixed", "muted"));
    else {
      const record = button(shortcut(key), () => {
        record.focus();
        record.textContent = "Press keys…";
        record.onkeydown = event => {
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat || event.isComposing || ["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
          const letter = event.key.length === 1 ? event.key.toLowerCase() : event.key;
          const chord = [event.ctrlKey || event.metaKey ? "Mod" : "", event.altKey ? "Alt" : "",
            event.shiftKey && letter !== "?" ? "Shift" : "", letter].filter(Boolean).join("+");
          record.onblur();
          if (letter === "Escape") return;
          if (!/^[^\s+]{1,16}$/.test(letter)) {
            status.textContent = "Choose a different key.";
            return;
          }
          const conflict = Object.entries(keymap).find(([other, [value]]) =>
            other !== key && value.toLowerCase() === chord.toLowerCase());
          if (conflict) {
            status.textContent = shortcut(conflict[0]) + " is already assigned to “" + conflict[1][1] + "”.";
            return;
          }
          void persist({ [key]: chord });
        };
      });
      record.ariaLabel = "Record shortcut for " + label;
      record.onblur = () => {
        record.onkeydown = null;
        record.textContent = shortcut(key);
      };
      const reset = button("Reset", () => persist({ [key]: null }), "quiet-button");
      reset.disabled = binding === defaultKeys[key];
      row.append(record, reset);
    }
    host.append(row);
  }
}

let wallpaperUrl, wallpaperVersion;
function previewWallpaper() {
  const chat = $("chat");
  chat.classList.toggle("has-wallpaper", Boolean(wallpaperUrl && $("wallpaper-enabled").checked));
  for (const key of ["dim", "blur"]) {
    const slider = $("wallpaper-" + key);
    const value = slider.value + (key === "dim" ? "%" : "px");
    slider.nextElementSibling.textContent = value;
    chat.style.setProperty("--wallpaper-" + key, value);
    $("wallpaper-preview").style.setProperty("--wallpaper-" + key, value);
  }
}
async function wallpaper(method, data) {
  const controls = $("wallpaper-controls");
  const status = $("wallpaper-status");
  controls.disabled = true;
  status.textContent = "";
  try {
    const { wallpaper: item } = await request("/api/wallpaper", method, data);
    if (!item || !wallpaperUrl || item.version !== wallpaperVersion) {
      const image = item && await request("/api/wallpaper/image?v=" + encodeURIComponent(item.version), "GET", undefined, true);
      if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
      wallpaperUrl = image && URL.createObjectURL(await image.blob());
      wallpaperVersion = item?.version;
      document.documentElement.style.setProperty("--wallpaper", wallpaperUrl ? 'url("' + wallpaperUrl + '")' : "none");
    }
    $("wallpaper-options").hidden = !item;
    $("wallpaper-enabled").checked = Boolean(item?.enabled);
    $("wallpaper-dim").value = item?.dim ?? 0;
    $("wallpaper-blur").value = item?.blur ?? 0;
    previewWallpaper();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    controls.disabled = false;
  }
}
$("wallpaper-import").onclick = () => $("wallpaper-file").click();
$("wallpaper-file").onchange = async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) {
    $("wallpaper-status").textContent = "Choose a file up to 16 MiB.";
    return;
  }
  const reader = new FileReader();
  reader.onload = () => wallpaper("PUT", { input: reader.result });
  reader.onerror = () => { $("wallpaper-status").textContent = "Could not read the file."; };
  if (/\.(json|css)$/i.test(file.name)) reader.readAsText(file);
  else reader.readAsDataURL(file);
};
$("wallpaper-remove").onclick = () => wallpaper("DELETE");
for (const key of ["enabled", "dim", "blur"]) {
  const control = $("wallpaper-" + key);
  control.oninput = previewWallpaper;
  control.onchange = () => wallpaper("PATCH", { [key]: key === "enabled" ? control.checked : control.valueAsNumber });
}

const detailLevels = ["Normal", "Thinking", "Verbose"];
let transcriptDetail = "Normal";
try {
  const saved = localStorage.getItem("penguin.transcriptDetail");
  if (detailLevels.includes(saved)) transcriptDetail = saved;
} catch { /* Private window. */ }
const detailControl = $("transcript-detail");
function displayDetailLevel() {
  document.documentElement.dataset.transcript = transcriptDetail;
  detailControl.querySelector("strong").textContent = transcriptDetail;
  detailControl.ariaLabel = "Transcript " + transcriptDetail + ". Switch to " +
    detailLevels[(detailLevels.indexOf(transcriptDetail) + 1) % detailLevels.length];
}
function cycleDetailLevel() {
  transcriptDetail = detailLevels[(detailLevels.indexOf(transcriptDetail) + 1) % detailLevels.length];
  try { localStorage.setItem("penguin.transcriptDetail", transcriptDetail); } catch { /* Private window. */ }
  displayDetailLevel();
  const scroll = $("scroll");
  const follow = followingChat(scroll);
  for (const view of new Set([currentView, ...runs.values()])) {
    for (const node of view.messages.querySelectorAll(".reasoning")) node.open = transcriptDetail !== "Normal";
    for (const node of view.messages.querySelectorAll(".tool-group, .tool-batch, .tool-status, details.plugin-inclusions")) {
      node.open = transcriptDetail === "Verbose" ||
        (transcriptDetail === "Thinking" && node.matches(".tool-group") && !!node.querySelector(".reasoning"));
    }
  }
  if (follow) scroll.scrollTop = scroll.scrollHeight;
  // Cycling past a level must not stack one toast per step.
  $("toasts").querySelector("[data-transcript]")?.remove();
  notice("Transcript · " + transcriptDetail, "success");
  $("toasts").lastElementChild.dataset.transcript = "";
}
displayDetailLevel();
chatMenuAction(detailControl, cycleDetailLevel);

const messageDurations = { normal: 1, long: 12 / 4.5, manual: Infinity };
let messageDuration = "normal";
try {
  const saved = localStorage.getItem("penguin.messageDuration");
  if (Object.hasOwn(messageDurations, saved)) messageDuration = saved;
} catch { /* Private window. */ }
$("message-duration").value = messageDuration;
$("message-duration").onchange = () => {
  messageDuration = $("message-duration").value;
  try { localStorage.setItem("penguin.messageDuration", messageDuration); }
  catch { return notice("Message duration applies only in this window.", "warning"); }
  notice("Messages now stay this long.", "success");
};

function notice(message, severity = "error") {
  if (!message) return;
  if (severity === "error") {
    $("alert").firstElementChild.textContent = message;
    $("alert").hidden = false;
    return;
  }
  // Keep the last status readable to existing desktop integrations without replacing a visible error.
  if ($("alert").hidden) $("alert").firstElementChild.textContent = message;
  const tray = $("toasts");
  const toast = el("div", undefined, "toast");
  toast.dataset.severity = severity;
  let remaining = (severity === "warning" ? 8000 : 4500) * messageDurations[messageDuration];
  let started;
  let timer;
  function dismiss() {
    clearTimeout(timer);
    toast.remove();
  }
  function pause() {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    remaining -= performance.now() - started;
  }
  function resume() {
    if (timer || toast.matches(":hover, :focus-within")) return;
    if (remaining === Infinity) return;
    started = performance.now();
    timer = setTimeout(dismiss, remaining);
  }
  const close = button("", dismiss, "icon");
  close.ariaLabel = "Dismiss notification";
  close.append(icon("close"));
  toast.append(icon(severity === "success" ? "check" : severity === "warning" ? "warning" : "chat"), el("span", message), close);
  toast.onmouseenter = close.onfocus = pause;
  toast.onmouseleave = close.onblur = resume;
  if (tray.childElementCount >= 3) tray.querySelector(".toast:not(:hover, :focus-within)")?.remove();
  tray.append(toast);
  resume();
}

// Active runs keep the configuration they started with. Servers report how many
// do; without that count, the earliest run a change reaches is still the next one.
const appliesNextRun = result => result?.activeRuns === undefined
  ? result?.appliesFrom === "next_run" : result.activeRuns > 0;

function savedNotice(message, result) {
  notice(appliesNextRun(result) ? message.replace(/\.$/, "") + " · Applies to the next run." : message, "success");
}

// Many settings save without a message of their own, so one note covers the
// configuration pages until the runs that were active at the last save have ended.
// Memory notes and chats are left out: their changes take effect at once.
const configurationViews = new Set(["settings", "integrations", "mcp", "hooks", "plugins", "skills", "files"]);
const hubViews = new Set(["integrations", "mcp", "skills", "hooks", "plugins"]);
let earlierRuns = [];
async function markNextRun(result) {
  if (!appliesNextRun(result)) return;
  // The run may belong to another window, or not be listed here yet.
  if (!runs.size) await restoreRuns();
  earlierRuns = [...runs.keys()];
  syncNextRunNote();
}

function syncNextRunNote() {
  earlierRuns = earlierRuns.filter(id => runs.has(id));
  const note = $("next-run-note");
  const text = earlierRuns.length && configurationViews.has(state.view)
    ? "Configuration saved · Applies to the next run. Active runs keep their earlier settings." : "";
  note.hidden = !text;
  if (note.lastElementChild.textContent !== text) note.lastElementChild.textContent = text;
  // Saved changes are announced above. Before that, say what saving will do.
  const banner = $("run-config-banner");
  const active = runs.size && !text && configurationViews.has(state.view)
    ? (runs.size === 1 ? "A run is active." : runs.size + " runs are active.") + " Changes apply to the next run." : "";
  banner.hidden = !active;
  if (banner.children[1].textContent !== active) banner.children[1].textContent = active;
}
$("run-config-banner").lastElementChild.onclick = () => {
  const id = [...runs.values()].find(view => view.sessionId)?.sessionId;
  if (id && id !== state.session?.id) void openSession(id);
  else show("chat");
};

let runtimeSettings;
let savingDefaultPermission = false;
// Settings forms with their own Save button, and project drafts kept while another project is open.
const manualForms = new Map();
const projectDrafts = new Map();
let projectFormOwner;
const projectContextFields = () => {
  const { instructions, loadInstructionFiles } = $("project-behavior").elements;
  return { instructions: instructions.value, loadInstructionFiles: loadInstructionFiles.checked };
};

function syncDefaultPermission() {
  const select = $("default-permission-preset");
  select.value = defaultPermissionPreset();
  select.disabled = !state.boot?.native || !runtimeSettings || settingsBusy() || savingDefaultPermission;
  describeDisabled(select, !state.boot?.native ? "Available in the desktop app." : !runtimeSettings ? "Loading security settings."
    : savingDefaultPermission ? "Saving permissions…" : "Wait for the current operation to finish.");
}

function runtimeSettingsPath(probe = false) {
  const params = new URLSearchParams();
  if (activeProject()?.id) params.set("projectId", activeProject().id);
  if (probe) params.set("probe", "true");
  return `/api/runtime/settings?${params}`;
}

function describeAgentSettings() {
  const autonomy = Number($("autonomy").value);
  const range = runtimeSettings?.autonomyRanges.find((range) => autonomy <= range.max);
  $("autonomy-value").textContent = range ? `${autonomy} · ${range.label}` : autonomy;
  $("autonomy-description").textContent = range?.description ?? "";
  const mode = $("prompt-settings").elements.promptMode.value;
  $("custom-instructions").hidden = mode === "standard";
  $("workflow-instructions").hidden = mode !== "advanced";
}

function describeSandboxEnforcement({ enforcement, diagnostic }) {
  if (diagnostic?.status === "blocked") return `Isolation test blocked. ${diagnostic.detail}`;
  switch (enforcement.status) {
    case "full":
      return diagnostic?.status === "available"
        ? "Full enforcement verified for the saved settings."
        : "Bubblewrap is required. Test the saved settings to verify isolation.";
    case "partial":
      return `Partial enforcement. ${enforcement.limitations.join(" ")}`;
    case "unavailable":
      return `Enforcement unavailable. ${enforcement.limitations.join(" ")}`;
  }
}

/** Bind the project form to another project. A draft belongs to the project it was written for. */
function claimProjectForm(project) {
  if (projectFormOwner === project) return false;
  if (projectFormOwner && settingsUi.locked("project-behavior")) projectDrafts.set(projectFormOwner, projectContextFields());
  projectFormOwner = project;
  settingsUi.setState("project-behavior", "saved");
  return true;
}

// Runtime settings describe one project. Drop them when the selection changes, so
// nothing can restore or save the previous project's values in the new one.
function syncRuntimeProject() {
  if (!claimProjectForm(activeProject()?.id)) return;
  runtimeSettings = undefined;
  for (const id of ["agent-settings", "prompt-settings", "project-behavior"]) $(id).querySelector("fieldset").disabled = true;
  $("project-behavior").reset();
  $("runtime-project-folder").textContent = "";
  manualForms.get("project-behavior")?.rebase();
  syncDefaultPermission();
  // Opening Settings loads them otherwise.
  if (state.view === "settings") void loadRuntimeSettings().catch((error) => notice(error.message));
}

/** `data` must describe the active project. */
function renderRuntimeSettings(data) {
  runtimeSettings = data;
  const project = activeProject()?.id;
  claimProjectForm(project);
  for (const [form, values] of [
    [$("agent-settings"), data.agent], [$("prompt-settings"), data.agent],
    [$("project-behavior"), data.project],
  ]) {
    form.querySelector("fieldset").disabled = form.id === "project-behavior" && !data.projectWorkspace;
    // Fields with unsaved edits keep them until they are saved or discarded.
    if (settingsUi.locked(form.id)) continue;
    for (const [name, value] of Object.entries(values)) {
      const field = form.elements.namedItem(name);
      if (!field) continue;
      if (field.type === "checkbox") field.checked = value;
      else field.value = Array.isArray(value) ? value.join("\n") : value;
    }
    manualForms.get(form.id)?.rebase();
  }
  if (projectDrafts.has(project)) {
    const draft = projectDrafts.get(project);
    projectDrafts.delete(project);
    const { instructions, loadInstructionFiles } = $("project-behavior").elements;
    instructions.value = draft.instructions;
    loadInstructionFiles.checked = draft.loadInstructionFiles;
    manualForms.get("project-behavior").sync();
  }
  $("core-prompt-version").textContent = `Protected core prompt v${data.core.version}`;
  $("core-prompt").textContent = data.core.text;
  $("runtime-project-folder").textContent = data.projectWorkspace ?? "Choose a project folder to save project behavior.";
  const prevCustom = state.boot?.defaults?.customSandbox;
  if (data.sandbox.customSandbox && state.boot?.defaults) state.boot.defaults.customSandbox = data.sandbox.customSandbox;
  if ((data.sandbox.permissionPreset && data.sandbox.permissionPreset !== defaultPermissionPreset()) ||
      (data.sandbox.customSandbox && data.sandbox.customSandbox !== prevCustom)) {
    if (data.sandbox.permissionPreset) state.boot.preferences.defaults.permissionPreset = data.sandbox.permissionPreset;
    renderPermission();
  }
  syncDefaultPermission();
  const { effectiveMode, effectiveNetwork, permissionMode, httpMcpEnforcement } = data.sandbox;
  const isolation = { "workspace-write": "Workspace write", "read-only": "Read-only workspace", off: "Host execution" };
  const approval = modeOptions.find(([value]) => value === permissionMode)?.[1] ?? permissionMode;
  $("runtime-sandbox-summary").textContent = `Saved policy · ${isolation[effectiveMode]} · ${effectiveNetwork === "host" ? "Host shell network" : "Shell network blocked"} · ${approval}`;
  $("sandbox-mcp-status").textContent = httpMcpEnforcement
    ? `Configured MCP integrations are allowed. HTTP MCP enforcement is ${httpMcpEnforcement.status}. HTTP servers use the app’s network access outside the shell sandbox.`
    : "Configured MCP integrations are blocked by the saved policy.";
  $("legacy-sandbox-policy").hidden = !data.sandbox.desktopMode;
  $("sandbox-diagnostic").textContent = describeSandboxEnforcement(data.sandbox);
  describeAgentSettings();
  settingsUi.refresh();
}

// Several forms save into these settings, and every answer describes all of them.
// Writes therefore run one after another (the server refuses overlapping ones),
// and a load only counts when no write or newer load started after it.
let runtimeWrites = Promise.resolve();
let runtimeRevision = 0;
let runtimeLoad = 0;
async function loadRuntimeSettings() {
  const projectId = activeProject()?.id;
  const load = ++runtimeLoad;
  const current = () => load === runtimeLoad && projectId === activeProject()?.id;
  for (;;) {
    let writes;
    do { writes = runtimeWrites; await writes; } while (writes !== runtimeWrites);
    if (!current()) return;
    const revision = runtimeRevision;
    const data = await request(runtimeSettingsPath());
    if (!current()) return;
    if (revision === runtimeRevision) return renderRuntimeSettings(data);
  }
}

async function saveRuntimeSettings(field, values, { quiet = false } = {}) {
  const projectId = activeProject()?.id;
  const path = runtimeSettingsPath();
  runtimeRevision++;
  const write = runtimeWrites.then(() => request(path, "PATCH", { [field]: values }));
  runtimeWrites = write.catch(() => {});
  const data = await write;
  if (projectId === activeProject()?.id) renderRuntimeSettings(data);
  // The answer describes another project, but agent settings are shared between them.
  else if (runtimeSettings) await loadRuntimeSettings().catch((error) => notice(error.message));
  if (!quiet) savedNotice("Settings saved.", data);
}

const integrationTypes = new Map([["mcp", "mcp"], ["hooks", "hook"], ["plugins", "plugin"]]);
const reasonLabels = {
  user: "Off for this runtime", "opt-in": "Requires your consent", vendor: "Managed by the vendor",
  runtime: "Unavailable for this runtime", disabled: "Disabled in configuration", untrusted: "Source is untrusted",
  incompatible: "Incompatible version", "missing-permission": "Permission required",
  dependency: "Requires another capability", conflict: "Conflicting capability",
};

async function loadCapabilities(runtime = activeRuntime()) {
  const view = state.view;
  const type = integrationTypes.get(view);
  if (!type || !state.boot) return;
  const panel = el("section", undefined, "capability-panel");
  panel.setAttribute("aria-label", "Runtime access");
  const title = $(view).querySelector(".section-title");
  const previous = $(view).querySelector(".capability-panel");
  const restore = rowFocus($(view), "data-capability");
  const tabFocused = previous?.contains(document.activeElement) && document.activeElement.matches("[data-runtime]");
  if (previous) previous.replaceWith(panel);
  else if (view === "plugins") $("plugin-list").after(panel);
  else title.after(panel);
  const tabs = el("div", undefined, "capability-tabs");
  const list = el("div", "Checking runtime access…");
  const summary = el("span", "", "sr-only");
  summary.setAttribute("role", "status");
  panel.append(summary);
  panel.append(el("h2", "Runtime access"), tabs, list);
  const counts = state.boot.capabilities.activeByRuntime;
  const projectId = activeProject()?.id;
  const params = new URLSearchParams({ runtime, includeInactive: "true" });
  if (projectId) params.set("projectId", projectId);
  const renderTabs = () => tabs.replaceChildren(...state.runtimes.map(({ id, label }) => {
    const tab = button(label, () => loadCapabilities(id), "runtime-tab");
    tab.dataset.runtime = id;
    tab.prepend(runtimeLogo(id));
    const dot = el("i", undefined, "runtime-dot");
    dot.dataset.state = counts[id] ? "active" : "off";
    tab.append(dot);
    dot.setAttribute("aria-hidden", "true");
    tab.title = counts[id] ? "Has active integrations" : "No active integrations";
    tab.setAttribute("aria-label", label + (counts[id] ? ", " + counts[id] + " active" : ", none active"));
    tab.setAttribute("aria-pressed", String(runtime === id));
    return tab;
  }));
  renderTabs();
  if (tabFocused) tabs.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  try {
    const { entries } = await request("/api/capabilities?" + params);
    if (!panel.isConnected) return;
    counts[runtime] = entries.filter((entry) => entry.state === "active").length;
    const restoreTab = rowFocus(tabs, "data-runtime");
    renderTabs();
    restoreTab();
    const rows = entries.filter((entry) => entry.type === type).map((entry) => {
      const row = el("div", undefined, "capability-row");
      row.dataset.capability = entry.id;
      const copy = el("div");
      copy.append(el("strong", entry.name));
      if (entry.reason) {
        const reason = el("small", integrationReasonLabel(entry.reason) || entry.reason);
        reason.dataset.reason = entry.reason;
        copy.append(reason);
      }
      const status = entry.state === "active" ? "active"
        : entry.state === "vendor-managed" ? "vendor-managed"
        : entry.state === "unsupported" ? "unavailable"
        : ({ user: "off", disabled: "off", "opt-in": "opt-in", untrusted: "needs-trust",
          "missing-permission": "permission-required", incompatible: "unavailable", conflict: "unavailable",
          dependency: "unavailable", runtime: "unavailable", vendor: "vendor-managed" }[entry.reason] ?? "off");
      const badge = el("span", integrationStatusLabel(status) || entry.reason || entry.state, "capability-status status-chip");
      badge.dataset.status = status;
      if (entry.reason) badge.title = integrationReasonLabel(entry.reason) || entry.reason;
      row.append(copy, badge);
      if (entry.toggleable) {
        const enabled = entry.state === "active";
        const toggle = button("", async () => {
          for (const control of panel.querySelectorAll("button")) control.disabled = true;
          try {
            await request("/api/capabilities", "PATCH", { runtime, projectId, id: entry.id, enabled: !enabled });
            if (entry.type === "mcp") {
              await reloadBoot();
              await loadCapabilities(runtime);
            } else if (await refreshIntegrationCounts() && entry.type === "hook") renderHooks();
          } catch (error) {
            notice(error.message);
          } finally {
            if (panel.isConnected && state.view === view) {
              await loadCapabilities(runtime);
              renderModel();
            }
          }
        }, "capability-toggle");
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-checked", String(enabled));
        toggle.setAttribute("aria-label", entry.name + " for " + runtimeNames[runtime]);
        if (entry.reason) toggle.setAttribute("aria-description", integrationReasonLabel(entry.reason) || entry.reason);
        toggle.disabled = settingsBusy();
        row.append(toggle);
      }
      return row;
    });
    summary.textContent = runtimeNames[runtime] + " · " + rows.length + " configured entries";
    list.replaceChildren(...(rows.length ? rows : [el("p", "No configured entries in this project.", "muted")]));
    if (document.activeElement === document.body) restore();
  } catch (error) {
    list.textContent = summary.textContent = error.message;
    list.append(button("Retry", () => loadCapabilities(runtime)));
  }
}

// Keep legacy #view links short. More specific routes carry only the parameters
// needed to reproduce the visible destination in this project.
let restoringRoute = false, routeReady = false, routeSaveHold = false, routeGeneration = 0;
const pendingViews = new Map();
const viewEndpoint = id => "/api/view-state?" + new URLSearchParams({ projectId: id });
const selectedSection = () => $("settings-categories").querySelector("[aria-current]");
function cancelRouteRestore() {
  routeGeneration++;
  restoringRoute = false;
}
function saveView(id) {
  const pending = pendingViews.get(id);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingViews.delete(id);
  void request(viewEndpoint(id), "PUT", pending.value).catch(() => { /* Older servers still support hash links. */ });
}

function sessionInProject(project) {
  const session = state.session;
  return session && project && (!session.projectId || session.projectId === project.id) ? session : null;
}

function updateRoute(push = false) {
  if (!state.boot) return;
  const project = activeProject();
  const session = sessionInProject(project);
  const { workbenchTab, filePath, details } = workbench.route;
  const section = selectedSection();
  $("breadcrumb-project").textContent = displayText(project?.name) || "Projects";
  $("breadcrumb-project").title = "Choose project · " + $("breadcrumb-project").textContent;
  $("breadcrumb-area").textContent = document.querySelector(`[data-view="${state.view}"] span:not([aria-hidden="true"])`)?.textContent ??
    $(state.view + "-title")?.textContent ?? "Chat";
  const leaf = $("breadcrumb");
  leaf.textContent = state.view === "chat" ? displayText(session?.title) :
    state.view === "settings" ? (section?.textContent?.trim() ?? "") : "";
  leaf.title = leaf.textContent;
  leaf.hidden = !leaf.textContent;
  const tab = $("breadcrumb-tab");
  tab.hidden = !workbenchTab || state.view === "settings";
  const tabLabel = workbenchTab ? ($("tab-" + workbenchTab)?.ariaLabel ?? $("tab-" + workbenchTab)?.getAttribute("aria-label")) : "";
  const stage = $("breadcrumb-stage");
  if (stage.dataset.tab !== (workbenchTab || "")) {
    stage.dataset.tab = workbenchTab || "";
    stage.title = stage.ariaLabel = tabLabel;
    stage.replaceChildren(el("span", tabLabel));
    if (workbenchTab) stage.append($("tab-" + workbenchTab).querySelector("svg").cloneNode(true));
  }
  $("breadcrumb-file").hidden = !filePath;
  $("breadcrumb-file").textContent = filePath ? " › " + filePath : "";
  $("breadcrumb-file").title = filePath || "";
  tab.title = tab.textContent;
  if (!routeReady || restoringRoute || routeSaveHold || (state.operation && state.session?.projectId && project?.id !== state.session.projectId)) return;

  const value = { view: state.view, chatId: session?.id ?? null, settingsSection: section?.dataset?.settings ?? null,
    workbenchTab: workbenchTab ?? null, filePath: filePath ?? null };
  const params = new URLSearchParams();
  if (value.chatId) params.set("chatId", value.chatId);
  if (state.view === "settings") params.set("settingsSection", value.settingsSection);
  if (workbenchTab) params.set("workbenchTab", workbenchTab);
  if (details) params.set("details", "open");
  if (state.view === "settings" && settingsAnchor?.section === value.settingsSection) params.set("anchor", settingsAnchor.anchor);
  if (filePath) params.set("filePath", filePath);
  if (params.size && project) params.set("projectId", project.id);
  const hash = "#" + state.view + (params.size ? "?" + params : "");
  if (location.hash !== hash) {
    const historyState = { ...value };
    if (push) history.pushState(historyState, "", hash);
    else history.replaceState(historyState, "", hash);
  }
  if (!project) return;
  const id = project.id;
  clearTimeout(pendingViews.get(id)?.timer);
  pendingViews.set(id, { value, timer: setTimeout(() => saveView(id), 250) });
}

function hashRoute() {
  const hash = location.hash.slice(1);
  const [name, ...parts] = hash.split("?")[0].split("/");
  const detail = parts[0] ?? null;
  const params = new URLSearchParams(hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "");
  const view = name === "workbench" ? "chat" : name || "chat";
  return {
    projectId: params.get("projectId"), view,
    chatId: params.get("chatId") || (name === "chat" ? detail : null),
    settingsSection: params.get("settingsSection") || (name === "settings" ? detail : null),
    anchor: params.get("anchor") || (name === "settings" && parts.length > 1 ? parts.slice(1, 3).join(".") : null),
    details: params.has("details") ? params.get("details") === "open" : undefined,
    workbenchTab: params.get("workbenchTab") || (name === "workbench" ? detail : null),
    filePath: params.get("filePath") || (name === "workbench" && parts.length > 1 ? parts.slice(1).join("/") : null),
  };
}

const routeChatId = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const routeSection = /^[a-z][a-z0-9-]{0,47}$/;
// A row inside a setting adds a second part, such as reasoning.gpt-5.
const routeAnchor = /^[a-z0-9][a-z0-9-]{0,47}(?:\.[a-z0-9][a-z0-9-]{0,95})?$/;

function safeRouteFilePath(value) {
  if (typeof value !== "string" || !value || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (/^([/\\]|[A-Za-z]:)/.test(value) ||
      value.split(/[\\/]/).some(part => part === "." || part === "..")) return null;
  const segments = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.length ? segments.join("/") : null;
}

async function restoreRoute(route, { restoreWorkbench = true, keepWorkbenchWhenMissing = false } = {}) {
  const generation = ++routeGeneration;
  restoringRoute = true;
  try {
    if (route.projectId && route.projectId !== activeProject()?.id) {
      if (state.boot.projects.some(project => project.id === route.projectId)) {
        await changeProject("/api/projects/active", "PUT", { id: route.projectId }, { fromRestore: true });
      }
      if (generation !== routeGeneration) return;
      if (route.projectId !== activeProject()?.id) return notice("Choose the linked project to open this view.");
    }
    if (generation !== routeGeneration) return;
    const projectId = activeProject()?.id;
    if (route.chatId && routeChatId.test(route.chatId) &&
        (route.chatId !== state.session?.id || (state.session?.projectId && state.session.projectId !== projectId))) {
      const session = await openSession(route.chatId, undefined, {
        expectedProjectId: projectId, fromRoute: true,
        isStale: () => generation !== routeGeneration,
      });
      if (generation !== routeGeneration) return;
      if (!session) return;
    } else if (route.view === "chat" && !route.chatId && state.session && !navigationLocked()) resetChat();
    if (generation !== routeGeneration) return;
    const view = $(route.view)?.classList.contains("view") ? route.view : "chat";
    if (view !== state.view) show(view, { push: false, cancelRestore: false });
    if (route.settingsSection) {
      const anchor = typeof route.anchor === "string" && routeAnchor.test(route.anchor) ? route.anchor : undefined;
      selectSettings(route.settingsSection, anchor, { restoring: true });
    }
    if (restoreWorkbench) {
      const filePath = safeRouteFilePath(route.filePath);
      const tab = route.workbenchTab ?? (filePath ? "files" : route.details ? "details" : null);
      if (tab || !keepWorkbenchWhenMissing || route.details === false) workbench.restore(tab, filePath, route.details);
    }
  } catch (error) { notice(error.message); }
  finally {
    if (generation === routeGeneration) {
      restoringRoute = false;
      updateRoute();
    }
  }
}

function show(name, { push = true, cancelRestore = true } = {}) {
  if (name !== "chat") chatFind.close();
  if (!$(name)?.classList.contains("view")) return;
  if (cancelRestore) cancelRouteRestore();
  hideSessionPreview();
  const changed = state.view !== name;
  state.view = name;
  // The title bar shows the run status of the open chat, so only the chat view shows it.
  // Not data-view: that marks the navigation buttons.
  document.documentElement.dataset.shownView = name;
  if (changed && name === "chat" && !state.busy) void threads.shown();
  void loadCapabilities();
  for (const section of document.querySelectorAll(".view")) section.hidden = section.id !== name;
  const suspensionChanged = workbench.suspend(name === "settings");
  if (cancelRestore && !suspensionChanged && name !== "settings") workbench.dismissOverlay({ navigate: false });
  closeSidebar();
  for (const nav of document.querySelectorAll("[data-view]")) {
    if (nav.dataset.view === name || (nav.id === "integrations-open" && hubViews.has(name))) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $("integration-hub").hidden = !hubViews.has(name);
  showHubCatalog(false);
  $("back-to-chat").hidden = name === "chat";
  syncNextRunNote();
  updateRoute(push && (changed || name === "chat"));
  if (changed) {
    const heading = $(name + "-title") ?? $("area");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  worktreeBadge($("chat-worktree"), name === "chat" && state.session?.worktree);
  $("chat-actions").hidden = name !== "chat" || !state.session?.id;
  $("chat-actions").open = false;
  $("project-picker").open = false;
  $("model-picker").open = false;
  if (name === "agents") {
    renderAgents();
    if (!state.busy) void loadAgents();
  }
  if (name === "skills") void skills.load();
  if (name === "memory") void refreshMemory();
  if (name === "files") renderSources();
  if (name === "mcp" && !$("mcp-catalog").hidden && !catalogData) void loadMcpCatalog();
  if (name === "settings" && state.boot) settingsUi.refresh();
  if (name === "settings" && state.boot) void loadEffectivePolicy();
  if (name === "settings" && state.boot) void loadRuntimeSettings().catch((error) => notice(error.message));
  if (name === "plugins" && !settingsBusy()) {
    void refreshIntegrationCounts().catch((error) => notice(error.message));
    if (!$("plugins-catalog").hidden) void loadPluginView("catalog");
    if (!$("plugins-claude").hidden) void loadPluginView("claude");
  }
}

function activeProject() {
  return state.boot?.projects.find(({ id }) => id === state.boot.projectId);
}

const runtimeNames = {};
const handoffs = new Map();
const pendingHandoff = () => handoffs.get(state.session?.id);
const activeRuntime = () => pendingHandoff()?.runtime || state.session?.runtime || state.draftRuntime || "penguin";
const runtimeInfo = () => state.runtimes?.find(({ id }) => id === activeRuntime());
const vendorDrafts = new Map();
let modelSave = Promise.resolve();
let providerModelOps = 0;
const segmentStart = () => state.session?.runtimeSegments?.at(-1)?.startEventIndex ?? 0;
const vendorKey = (key = composerKey()) => activeRuntime() + ":" + key + ":" + segmentStart();
const catalogKey = () => JSON.stringify([activeRuntime(), activeProject()?.id, state.session?.id, segmentStart()]);
const catalog = () => state.catalog?.key === catalogKey() ? state.catalog : undefined;
const providerRuntime = () => runtimeInfo()?.modelSource === "provider";
const sessionRuntime = () => runtimeInfo()?.modelSource === "session";

function runtimeLogo(id) {
  const logo = icon(id);
  logo.classList.add("runtime-logo");
  logo.dataset.runtimeId = id;
  return logo;
}

const modelFamilies = [
  ["claude", /^(claude|fable|opus|sonnet|haiku)(?=\d|$)/],
  ["brand-moonshot", /^(kimi|moonshot)(?=\d|$)/],
  ["brand-openai", /^(gpt|o[134]|chatgpt|codex|astra|luna|sol|terra)(?=\d|$)/],
  ["brand-gemini", /^(gemini|gemma)(?=\d|$)/],
  ["brand-deepseek", /^deepseek(?=\d|$)/],
  ["brand-qwen", /^(qwen|qwq)(?=\d|$)/],
  ["brand-meta", /^llama(?=\d|$)/],
  ["brand-mistral", /^(mistral|mixtral|codestral|devstral)(?=\d|$)/],
  ["brand-xai", /^grok(?=\d|$)/],
  ["brand-glm", /^(glm|chatglm)(?=\d|$)/],
  ["brand-subq", /^(subq|savant)(?=\d|$)/],
  ["brand-tencent", /^(tencent|tencentcloud|hunyuan)(?=\d|$)/],
  ["brand-nvidia", /^(nvidia|nemotron)(?=\d|$)/],
  ["brand-kilo", /^(kilo|kilocode)(?=\d|$)/],
  ["brand-amazon", /^(amazon|aws|bedrock|nova)(?=\d|$)/],
  ["brand-sensenova", /^(sensenova|sensetime)(?=\d|$)/],
  ["brand-baidu", /^(baidu|ernie)(?=\d|$)/],
  ["brand-huawei", /^(huawei|huaweicloud|pangu)(?=\d|$)/],
];

function modelFamilyLogo(modelId, modelName, fallback = activeRuntime()) {
  // Prefer the model over the hosting namespace (e.g. opencode/deepseek-v3).
  const parts = (modelId || "").split("/");
  for (const source of [parts.pop(), modelName, ...parts.reverse()]) {
    const tokens = (source || "").toLowerCase().split(/[^a-z0-9]+/);
    const family = modelFamilies.find(([, pattern]) => tokens.some(token => pattern.test(token)));
    if (family) return family[0];
  }
  return fallback;
}

const vendorSelection = () => vendorDrafts.get(vendorKey()) ?? (pendingHandoff() ? undefined : state.session?.settings?.runtimeSelection);

function vendorModels() {
  const config = !pendingHandoff() && state.session?.settings?.runtimeConfiguration;
  return catalog()?.models ?? config?.models?.map((model) => ({
    ...model, defaultModel: model.id === config.model,
    efforts: model.id === config.model ? config.efforts.map(({ id }) => id) : [],
    defaultEffort: config.effort,
  })) ?? [];
}

// A restored chat may have a selection before its vendor catalog has loaded.
function vendorModes(model, selection = vendorSelection()) {
  const models = catalog()?.models;
  const row = models?.find(item => item.id === model);
  const saved = !models && selection?.model === model;
  const runtime = activeRuntime();
  return {
    ...(selection?.fast && (runtime === "claude" || runtime === "codex") &&
      (saved || (row?.fast && !row.fast.unavailable)) ? { fast: true } : {}),
    ...(selection?.ultracode && runtime === "claude" && (saved || row?.ultracode) ? { ultracode: true } : {}),
  };
}

function renderVendorModes() {
  const runtime = activeRuntime();
  const model = ["claude", "codex"].includes(runtime) ? $(runtime + "-model").value : "";
  const row = catalog()?.models?.find(item => item.id === model);
  const modes = vendorModes(model);
  for (const mode of ["fast", "ultracode"]) {
    const control = $("picker-" + mode);
    const unavailable = mode === "fast" && row?.fast?.unavailable;
    control.parentElement.hidden = !row?.[mode] || (mode === "ultracode" && runtime !== "claude");
    control.disabled = Boolean(state.busy || state.operation || unavailable);
    control.setAttribute("aria-checked", String(Boolean(modes[mode])));
  }
  $("fast-note").textContent = [row?.fast?.note, row?.fast?.unavailable].filter(Boolean).join(" ");
}

function renderVendorSelection() {
  const { id, label } = runtimeInfo();
  const selection = vendorSelection();
  const models = vendorModels();
  const selected = models.find((item) => selection?.model ? item.id === selection.model : item.defaultModel);
  const model = $(id + "-model");
  const effort = $(id + "-effort");
  choices(model, [["", sessionRuntime() ? "Use session setting" : label + " default"],
    ...models.map(({ id, name }) => [id, name])], selection?.model || selected?.id);
  const levels = selected?.efforts ?? [];
  const labels = pendingHandoff() ? undefined : state.session?.settings?.runtimeConfiguration?.efforts;
  choices(effort, [["default", sessionRuntime() ? "Use session setting" : "Auto"],
    ...levels.filter((key) => key !== "default").map((key) =>
      [key, labels?.find(({ id }) => id === key)?.name ?? effortLabel(key)])], selection?.effort);
  model.disabled = state.busy || !models.length;
  effort.disabled = state.busy || !selected;
  $(id + "-model-note").textContent = selection?.model && models.length && !selected
    ? "Saved model unavailable. Choose a model before sending."
    : sessionRuntime() && selected && !selected.defaultModel
      ? "Reasoning choices update after the model changes on the next turn."
      : selection?.effort && selection.effort !== effort.value && models.length ? "Saved effort unavailable. Using the default." : "";
  return { selected, effort };
}

function runtimeError(runtime, message) {
  const login = state.runtimes.find(({ id }) => id === runtime)?.loginCommand;
  return login && /auth|sign[ -]?in|log ?in|credentials|api key|401|403/i.test(message)
    && !message.includes(login) ? message + " Run " + login + ", then retry." : message;
}

async function loadRuntimeModels() {
  const runtime = activeRuntime();
  const projectId = activeProject()?.id;
  if (!projectId || !runtimeInfo()?.installed) return;
  if (catalog()?.loading) return catalog().ready;
  const params = new URLSearchParams({ projectId });
  if (state.session?.id && !pendingHandoff()) params.set("session", state.session.id);
  const pending = { key: catalogKey(), loading: true, models: catalog()?.models };
  state.catalog = pending;
  if (pendingHandoff()) pendingHandoff().catalog = pending;
  renderModelPicker();
  pending.ready = request(`/api/runtimes/${runtime}/models?${params}`).then(
    ({ models }) => { pending.models = models; },
    error => { pending.error = runtimeError(runtime, error.message); },
  ).finally(() => {
    pending.loading = false;
    if (catalog() === pending) renderModel();
  });
  return pending.ready;
}

function renderRuntime() {
  const id = activeRuntime();
  const info = runtimeInfo();
  $("handoff-hint").hidden = !pendingHandoff() || state.busy;
  $("handoff-hint").textContent = pendingHandoff() ? "Next message hands off to " + info.label : "";
  $("prompt").placeholder = info.features.commands ? "Ask Code Penguin · / skills & commands · @ plugins, files & sessions" : "Message " + info.label;
  const select = $("runtime");
  choices(select, state.runtimes.map(({ id, label }) => [id, label]), id);
  select.disabled = Boolean(state.busy || state.operation || !state.boot);
  for (const runtime of state.runtimes) $(runtime.id + "-selection").hidden = id !== runtime.id;
  const count = state.boot.capabilities?.activeByRuntime?.[id] ?? 0;
  $("runtime-note").hidden = false;
  $("runtime-note").textContent = !info.installed ? `Install ${info.label} and sign in with ${info.loginCommand}.`
    : info.features.requiresWorkspace && !activeProject()?.workspace ? "Choose a workspace folder first."
    : `${count} active capabilities · ${info.steering ? "Supports mid-turn guidance" : "Send between turns"}` +
      (state.session ? " · Switching shares a summary with the selected runtime" : "");
  renderPermission();
}

function pickerModelRows() {
  if (providerRuntime()) {
    const models = catalog()?.models ?? profiles().flatMap((profile) => profile.models.map((id) =>
      ({ provider: profile.id, id, name: desktopModelName(profile, id) })));
    const groups = Map.groupBy(models, model => model.provider);
    return profiles().flatMap(({ id: provider, label: owner, reasoningByModel }) => (groups.get(provider) ?? []).map(({ id, name }) => {
      return {
        key: `${provider}:${id}`, id, name, provider, owner, reasoning: reasoningByModel?.[id],
        selected: $("provider").value === provider && $("model").value === id,
        apply: () => {
          $("provider").value = provider;
          choices($("model"), modelOptions(provider), id);
          $("model").dispatchEvent(new Event("change"));
        },
      };
    }));
  }
  const model = $(activeRuntime() + "-model");
  return vendorModels().map(({ id, name }) => ({
    key: id, id, name, owner: runtimeInfo().label, selected: model.value === id,
    apply: () => {
      model.value = id;
      $(activeRuntime() + "-effort").value = "default";
      model.dispatchEvent(new Event("change"));
    },
  }));
}

function pickerEffortRows() {
  const control = $(providerRuntime() ? "reasoning-mode" : activeRuntime() + "-effort");
  // "Auto" alone is no choice.
  if (control.options.length < 2 && (!providerRuntime() || effort.data)) return [];
  return Array.from(control.options, ({ value, textContent }) => ({
    key: value, name: textContent, selected: control.value === value,
    apply: () => {
      control.value = value;
      control.dispatchEvent(new Event("change"));
    },
  }));
}

/** Two-pane model/effort picker. The native selects remain the state owners. */
function renderModelPicker() {
  if (!state.boot) return;
  const runtime = activeRuntime();
  $("runtime-tabs").replaceChildren(...state.runtimes.map(({ id, label }) => {
    const control = button(label, () => {
      if (id === runtime || state.busy) return;
      $("runtime").value = id;
      $("runtime").dispatchEvent(new Event("change"));
    }, "runtime-tab");
    control.prepend(runtimeLogo(id));
    control.dataset.runtime = id;
    control.setAttribute("aria-pressed", String(id === runtime));
    control.disabled = Boolean(state.busy);
    return control;
  }));

  const search = $("model-search").value.trim().toLowerCase();
  const rows = pickerModelRows();
  const visible = rows.filter((row) => !search || `${row.name} ${row.id} ${row.owner}`.toLowerCase().includes(search));
  if (!visible.length) {
    const message = search ? "No matching models." : catalog()?.error ??
      (catalog()?.loading ? "Loading models…" : sessionRuntime() ? "Start a turn to discover session models."
        : providerRuntime() ? "Add a provider in Settings to choose a model." : "No models available.");
    const empty = [el("p", message, "picker-empty")];
    if (!search && providerRuntime() && !profiles().length) {
      const setup = button("Set up provider…", () => {
        $("model-picker").open = false;
        providerDialog(undefined, { testOnSave: true });
      }, "quiet-button model-picker-setup");
      setup.id = "picker-setup-provider";
      setup.disabled = !state.boot.native || navigationLocked();
      describeDisabled(setup, state.boot.native ? "Wait for the current operation to finish." : "Available in the desktop app.");
      empty.push(setup);
    }
    $("model-choices").replaceChildren(...empty);
  } else {
    const items = [];
    let provider;
    for (const row of visible) {
      if (row.provider !== provider) {
        provider = row.provider;
        const heading = el("div", row.owner, "picker-group-label");
        heading.setAttribute("role", "presentation");
        items.push(heading);
      }
      const control = button("", row.apply, "picker-row");
      control.disabled = state.busy || state.operation;
      control.setAttribute("role", "option");
      control.dataset.model = row.key;
      control.setAttribute("aria-selected", String(Boolean(row.selected)));
      const copy = el("span", undefined, "picker-copy");
      copy.append(el("strong", row.name));
      if (row.provider) control.setAttribute("aria-label", row.name + " · " + row.owner);
      else copy.append(el("small", row.owner));
      const logo = icon(modelFamilyLogo(row.id, row.name));
      logo.classList.add("runtime-logo");
      control.append(logo, copy);
      if (row.reasoning?.modes.length > 1) {
        const { modes, control: mapping } = row.reasoning;
        const levels = modes.filter(mode => mode !== "default");
        const compact = mode => mode === "xhigh" ? "XHigh" : effortLabel(mode);
        const label = mapping === "thinking.type" || levels.length <= 2 ? levels.map(effortLabel).join(" · ")
          : compact(levels[0]) + "–" + compact(levels.at(-1));
        const badge = el("span", label, "picker-model-reasoning");
        badge.title = modes.map(effortLabel).join(", ");
        control.setAttribute("aria-description", "Reasoning: " + badge.title);
        control.append(badge);
      }
      if (row.selected) control.append(icon("check"));
      items.push(control);
    }
    $("model-choices").replaceChildren(...items);
  }

  const efforts = pickerEffortRows();
  $("effort-title").textContent = `${providerRuntime() ? "" : `${runtimeNames[runtime]} `}Reasoning`;
  $("effort-choices").replaceChildren(...(efforts.length ? efforts.map((row) => {
    const control = button(row.name, row.apply, "picker-row effort-row");
    control.disabled = state.busy || state.operation;
    control.setAttribute("role", "option");
    control.dataset.effort = row.key;
    control.setAttribute("aria-selected", String(Boolean(row.selected)));
    if (row.selected) control.append(icon("check"));
    return control;
  }) : [el("p", "No reasoning options.", "picker-empty")]));

  renderVendorModes();
  const locked = state.busy || state.operation ? "Wait for the current operation to finish to change models or reasoning." : "";
  for (const control of $("model-picker").querySelectorAll("button:disabled")) describeDisabled(control, locked);
  const note = [locked, rows.length ? catalog()?.error : "", $(providerRuntime() ? "reasoning-status" : runtime + "-model-note").textContent,
    $("runtime-note").textContent].filter(Boolean).join(" ");
  $("picker-note").textContent = note;
  $("picker-note").hidden = !note;
}

function describeDisabled(control, reason) {
  if (control.disabled) {
    if (!reason) return;
    if (control.title !== control.getAttribute("aria-description")) control.dataset.enabledTitle = control.title;
    control.title = reason;
    control.setAttribute("aria-description", reason);
  } else if (control.dataset.enabledTitle !== undefined) {
    if (control.title === control.getAttribute("aria-description")) control.title = control.dataset.enabledTitle ?? "";
    control.removeAttribute("aria-description");
    delete control.dataset.enabledTitle;
  }
}

let nonGitProject;
function syncWorktreeButton() {
  const project = activeProject();
  const reason = !project ? "Choose a project first." : !state.boot?.trust?.trusted
    ? "Trust this project to create a worktree." : nonGitProject === project.id
      ? "This project is not a Git repository." : "";
  $("new-worktree").disabled = $("new").disabled || Boolean(reason);
  $("new-worktree").title = reason || "New chat in worktree";
}

function syncControls() {
  const booted = Boolean(state.boot);
  const operating = Boolean(state.operation);
  const runActive = Boolean(state.run);
  // Branch and composer controls belong to the selected conversation.
  const runLocked = state.busy || operating || !booted;
  const tree = state.session?.worktree;
  workbench.syncChat(state.session?.id, runLocked, currentView.activity, tree?.missing ? undefined : tree?.path);
  worktreeBadge($("chat-worktree"), state.view === "chat" && tree);
  guidance.show();
  // Shared configuration only waits for exclusive operations. Runs keep the
  // configuration they started with.
  syncNextRunNote();
  const settingsLocked = settingsBusy() || !booted;
  for (const control of document.querySelectorAll("#onboarding-checklist-open, #setup-card button")) {
    control.disabled = !routeReady || !booted || navigationLocked() || Boolean(permissionSave);
    describeDisabled(control, "Setup is available when the current operation finishes.");
  }
  for (const control of document.querySelectorAll("#empty-setup-model, #composer-setup-model, #picker-setup-provider, #providers .state-action")) {
    control.disabled = !state.boot?.native || navigationLocked();
    describeDisabled(control, !state.boot?.native ? "Available in the desktop app." : "Wait for the current operation to finish.");
  }
  syncDefaultPermission();
  $("reset-prompt").disabled = settingsLocked;
  // Rename, details, export and Stop and delete stay usable during a run.
  const runSafeLocked = operating || (state.busy && !runActive) || !booted;
  const chatActionsLocked = runSafeLocked || !state.session?.id;
  $("plugin-controls").disabled = settingsLocked;
  for (const control of document.querySelectorAll("[data-integration-action], #mcp-empty button, #hooks-empty button")) {
    if (!state.boot?.native || control.dataset.integrationAction === "skills") continue;
    control.disabled = settingsLocked;
    describeDisabled(control, "Wait for the current operation to finish.");
  }
  for (const id of ["prompt-settings", "project-behavior"]) {
    $(id).querySelector("button[type=submit]").disabled = settingsLocked;
  }
  for (const toggle of document.querySelectorAll(".capability-toggle:not(#skills *, .picker-mode *)")) toggle.disabled = settingsLocked;
  $("run-auto").disabled = runLocked || !providerRuntime();
  $("run-auto").parentElement.hidden = !providerRuntime();
  for (const id of ["rename", "delete", "export"]) $(id).disabled = chatActionsLocked;
  $("delete").lastChild.textContent = runActive ? "Stop and delete chat…" : "Delete chat";
  $("delete").title = runActive ? "Stop the running turn, wait for its tools to finish, then delete this chat" : "";
  $("provider").disabled = $("model").disabled = runLocked || !profiles().length;
  $("runtime").disabled = runLocked;
  for (const control of $("permission-mode").querySelectorAll("[data-permission]")) {
    control.disabled = runLocked || Boolean(permissionSave);
    describeDisabled(control, permissionSave ? "Saving permissions…" : "Wait for the current operation to finish.");
  }
  for (const control of document.querySelectorAll("[data-branch-action], #branch-origin button")) control.disabled = runLocked;
  for (const control of document.querySelectorAll("[data-variant-step]")) {
    const boundary = control.hasAttribute("data-variant-boundary");
    control.disabled = runLocked || boundary;
    describeDisabled(control, boundary ? "No more responses in this direction." : "Wait for the current operation to finish.");
  }
  if ($("resume-branch")) $("resume-branch").hidden = runLocked;
  syncDraft();
  $("stop").hidden = !state.run;
  $("stop").disabled = Boolean(currentView.stopping);
  $("stop-label").hidden = !currentView.stopping;
  $("stop").ariaLabel = $("stop").title = currentView.stopping ? "Stopping…" : "Stop run";
  const project = activeProject();
  for (const option of $("projects").children) {
    option.disabled = navigationLocked() || !state.boot?.native;
    const count = [...runs.values()].filter(view => view.projectId === option.dataset.project).length;
    option.querySelector(".project-running").textContent = count ? count + " running" : "";
  }
  for (const id of ["rename-project", "delete-project", "edit-project-sources", "add-note", "import-note"]) {
    $(id).disabled = settingsLocked || !state.boot?.native || !project;
  }
  // Both change the project list. Removing a project also waits for its own runs.
  const projectRunning = Boolean(project) && [...runs.values()].some(view => view.projectId === project.id);
  if (navigationLocked()) $("rename-project").disabled = $("delete-project").disabled = true;
  if (projectRunning) $("delete-project").disabled = true;
  describeDisabled($("delete-project"), !state.boot?.native ? "Available in the desktop app." : !project ? "Select a project first."
    : projectRunning ? "Stop this project’s runs first." : "Wait for the current operation to finish.");
  $("new").disabled = navigationLocked() || !project;
  syncWorktreeButton();
  $("edit-attachments").disabled = runLocked || !state.session?.id;
  const picker = window.penguinDesktop?.chooseSources;
  $("attach").disabled = $("attach-folder").disabled = !project || !picker || state.picking;
  $("attach-image").disabled = !project || state.picking || !window.penguinDesktop?.readClipboardImage;
  $("attach-image").title = window.penguinDesktop?.readClipboardImage ? "Attach clipboard image" : "Paste directly into the message";
  $("attach-mention").disabled = !project || state.picking || !(runtimeInfo()?.features.localTools || runtimeInfo()?.features.commands);
  $("attach").title = picker ? "Attach files" : "File selection is available in the desktop app";
  $("insert-code").disabled = !project || state.picking;
  $("dictation").hidden = !project;
  describeDisabled($("insert-code"), state.picking ? "Finish choosing attachments." : "Select a project first.");
  for (const control of $("pending-attachments").querySelectorAll(".attachment-remove")) control.disabled = state.picking;
  $("files-open").disabled = $("memory-open").disabled = !project;
  $("discover").disabled = runLocked || !project || !state.boot?.mcp.some(item => !item.disabled && item.enabledInProject !== false);
  for (const node of document.querySelectorAll("#add-mcp,#add-provider,#add-hook,#defaults [type=submit],#fallback-form [type=submit],[data-edit]")) {
    const local = node.matches("#add-project,#empty-add-project,#add-provider,#providers [data-edit]");
    node.disabled = (local ? navigationLocked() : settingsLocked) || !state.boot?.native ||
      (node.matches("#add-note,#import-note") && !project) ||
      (node.id === "edit-fallbacks" && !profiles().length);
  }
  describeDisabled($("discover"), state.busy ? "Wait for this chat’s response to finish." : operating ? "Wait for the current operation to finish."
    : !project ? "Select a project first." : "Enable an MCP server in this project first.");
  $("add-skill").disabled = $("import-skill").disabled = !state.boot?.native;
  for (const control of document.querySelectorAll("[data-catalog-native]")) {
    control.disabled = !state.boot?.native;
    describeDisabled(control, "Available in the desktop app.");
  }
  syncSessionControls(runLocked, runSafeLocked);
  for (const link of document.querySelectorAll('[data-open-view="memory"], [data-open-view="files"]')) {
    link.disabled = !project;
    describeDisabled(link, "Select a project first.");
  }
  const locked = !booted ? "Loading settings." : "Wait for the current operation to finish.";
  $("attachment-reason").textContent = !project ? "Select a project first." : !picker ? "Attach files in the desktop app."
    : state.picking ? "Finish choosing attachments." : "";
  $("attachment-reason").hidden = !$("attachment-reason").textContent;
  const desktop = "Available in the desktop app.";
  for (const node of document.querySelectorAll("#settings button, [data-edit], #add-mcp, #add-hook, #add-skill, #import-skill")) {
    if (node.dataset.openView) continue;
    const nativeOnly = node.matches("[data-edit], #defaults button, #composer-settings button, #add-provider, #add-mcp, #add-hook, #add-skill, #import-skill");
    describeDisabled(node, nativeOnly && !state.boot?.native ? desktop :
      node.id === "edit-fallbacks" && !profiles().length ? "Add a provider first." :
      locked);
  }
  for (const id of ["new", "files-open", "memory-open", "thread-picker-open", "attach", "attach-folder", "discover"]) {
    describeDisabled($(id), !project ? "Select a project first." : id.startsWith("attach") && !picker ? desktop :
      id === "discover" && !runLocked ? "Enable an MCP server for this project first." : locked);
  }
  for (const node of document.querySelectorAll("[data-branch-action], #branch-origin button, #run-auto, .attachment-remove")) {
    describeDisabled(node, locked);
  }
  syncReasoningControls();
}

function syncSessionControls(runLocked, runSafeLocked) {
  const project = activeProject();
  for (const node of document.querySelectorAll("[data-session-control]")) {
    const owner = node.closest(".session-row")?.dataset.sessionId;
    node.disabled = node.hasAttribute("data-run-safe") ? runSafeLocked : owner ? navigationLocked() || Boolean(runFor(owner)) : runLocked;
    if (!node.hasAttribute("data-delete-chat")) describeDisabled(node, "Wait for the current operation to finish.");
  }
  for (const node of document.querySelectorAll("[data-delete-chat]")) {
    const running = runFor(node.dataset.deleteChat);
    node.disabled = navigationLocked();
    node.lastChild.textContent = running ? "Stop and delete chat…" : "Delete chat";
    node.title = running ? "Stop the running turn, wait for its tools to finish, then delete this chat" : "";
  }
  $("thread-picker-open").disabled = navigationLocked() || !project;
  // The running chat stays clickable while its stream is active.
  for (const row of document.querySelectorAll(".session-row")) {
    const open = row.querySelector(".session");
    if (!open) continue;
    const run = runFor(row.dataset.sessionId);
    row.classList.toggle("running", Boolean(run));
    open.disabled = navigationLocked();
  }
}

const canQueueAfterRun = () => Boolean(state.run && state.boot?.defaults?.queueAfterRun !== false && state.session?.id);

function sendAction(override) {
  if (!state.run) return "Send";
  if (override === "after" || !state.steer || pendingAttachments().length || attachedSkills(pendingContext()).length) return "Queue after run";
  if (guidance.mode !== "queued") return "Steer";
  const steer = state.boot.defaults.duringRunMode === "steer";
  return steer !== (override === "alternate") ? "Steer" : "Queue";
}

function syncDraft() {
  syncPromptContext();
  previewLinks($("prompt").value);
  const length = $("prompt").value.length;
  const limit = $("prompt").maxLength;
  $("prompt-count").hidden = length < limit * 0.8;
  $("prompt-count").textContent = length + " / " + limit;
  $("prompt-count").classList.toggle("near-limit", length >= limit * 0.9);
  const countStatus = $("prompt-count-status");
  const warning = length > limit ? `Message exceeds the ${limit} character limit.`
    : length === limit ? `Message limit reached. ${limit} characters.`
    : length >= limit * 0.9 ? `Message is at least 90% of the ${limit} character limit.` : "";
  if (countStatus.textContent !== warning) countStatus.textContent = warning;
  const project = activeProject();
  const info = runtimeInfo();
  const missingModel = !providerRuntime() && vendorSelection()?.model && vendorModels().length && !$(activeRuntime() + "-model").value;
  const action = sendAction();
  const canAlternate = action !== "Queue after run" && state.run && state.steer && guidance.mode === "queued";
  const enter = state.boot?.defaults.enterToSend;
  const key = enter ? "send" : "alternate";
  const verb = action === "Send" ? "send" + (info?.features.commands ? " · / for commands" : info?.steering ? " · Guidance available during turns" : "")
    : action === "Queue" ? "queue guidance for the next step"
    : action === "Steer" ? (canAlternate ? "steer this turn" : "guide this turn") : "queue follow-up after run";
  const hint = $("send-hint");
  hint.replaceChildren();
  hint.append(el("kbd", shortcut(key)), " to " + verb);
  if (enter && canAlternate) hint.append(" · ", el("kbd", shortcut("alternate")), " " + sendAction("alternate"));
  if (state.steer && action !== "Queue after run" && canQueueAfterRun()) hint.append(" · ", el("kbd", shortcut("after")), " Queue after run");
  const blocked = !state.boot ? "Loading settings." : !project ? "Select a project first."
    : currentView.stopping ? "Stopping… Wait for the run to finish."
    : state.picking ? "Finish choosing attachments."
    : $("editing-message") ? "Finish editing your message first."
    : state.operation || (state.busy && !state.run) ? "Wait for the current operation to finish."
    : guidance.sending ? "Sending guidance…"
    : state.run ? (action === "Queue after run" && !canQueueAfterRun() ? "Wait for the run to finish or enable follow-ups in Settings." : "")
    : missingModel ? "Configure a model first." : !info?.installed ? "Runtime unavailable."
    : info.features.requiresWorkspace && !project.workspace ? "Select a workspace first."
    : providerRuntime() && (effort.saving || !(effort.data || effort.error)) ? "Waiting for model settings." : "";
  if ($("resume-run")) $("resume-run").disabled = Boolean(blocked);
  const drafted = $("prompt").value.trim() || pendingAttachments().length;
  const reason = blocked || (length > limit ? "Shorten your message to 48000 characters." : "")
    || (drafted ? "" : state.run ? "Enter a message." : "Enter a message or attach a file.");
  const send = $("send");
  $("send-label").textContent = action;
  send.disabled = Boolean(reason);
  send.title = action + (hint.textContent ? " · " + hint.textContent : "");
  send.ariaLabel = action;
  const keys = [key];
  if (canAlternate && enter) keys.push("alternate");
  if (canQueueAfterRun()) keys.push("after");
  send.setAttribute("aria-keyshortcuts", keys.map(ariaShortcut).join(" "));
  describeDisabled(send, reason);
  const explanation = action === "Queue after run" && (pendingAttachments().length || attachedSkills(pendingContext()).length)
    ? "Attachments and skills require a new turn." : "";
  $("send-reason").textContent = reason || explanation;
  // An empty composer needs no visible instruction. Screen readers still get it.
  $("send-reason").hidden = reason ? !blocked && !drafted && length <= limit : !explanation;
  if (state.boot) {
    projectContext();
    scheduleDraftSave();
    refreshQueueRail();
  }
}

let sessionPreviewNode;
let sessionPreviewAnchor;

function positionSessionPreview() {
  if (!sessionPreviewNode || !sessionPreviewAnchor?.isConnected) return;
  const rect = sessionPreviewAnchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right + 10, window.innerWidth - sessionPreviewNode.offsetWidth - 8));
  const top = Math.max(8, Math.min(rect.top - 4, window.innerHeight - sessionPreviewNode.offsetHeight - 8));
  sessionPreviewNode.style.left = `${left}px`;
  sessionPreviewNode.style.top = `${top}px`;
}

function hideSessionPreview() {
  sessionPreviewNode?.remove();
  sessionPreviewNode = undefined;
  if (sessionPreviewAnchor?.isConnected) sessionPreviewAnchor.removeAttribute("aria-describedby");
  sessionPreviewAnchor = undefined;
}

function showSessionPreview(target, item) {
  hideSessionPreview();
  const preview = item.preview;
  const text = preview?.lastMessage || preview?.firstPrompt;
  const meta = [];
  if (item.tags?.length) meta.push(...item.tags.map(displayText));
  if (item.attachmentCount) meta.push(`${item.attachmentCount} attachment${item.attachmentCount === 1 ? "" : "s"}`);
  if (runFor(item.id)) meta.push("Running");
  if (!text && !meta.length) return;
  const card = el("div", undefined, "session-preview");
  card.id = "session-preview";
  card.setAttribute("role", "tooltip");
  card.append(el("strong", displayText(item.title || "New chat")));
  if (text && preview?.lastMessage && preview.lastRole) {
    card.append(el("small", preview.lastRole === "user" ? "You" : "Assistant", "session-preview-role"));
  }
  if (text) card.append(el("p", displayText(text)));
  if (meta.length) {
    const list = el("div", undefined, "session-preview-meta");
    list.append(...meta.map((label) => el("span", label)));
    card.append(list);
  }
  document.body.append(card);
  target.setAttribute("aria-describedby", "session-preview");
  sessionPreviewNode = card;
  sessionPreviewAnchor = target;
  positionSessionPreview();
}

window.addEventListener("scroll", (event) => {
  if (!sessionPreviewNode) return;
  if (sessionPreviewAnchor && event.target instanceof Node && event.target.contains?.(sessionPreviewAnchor)) {
    positionSessionPreview();
    return;
  }
  hideSessionPreview();
}, true);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hideSessionPreview();
});

// A re-render swaps the hovered row without a mouseleave, so also close once the pointer is elsewhere.
document.addEventListener("mouseover", (event) => {
  if (!sessionPreviewAnchor || sessionPreviewAnchor === document.activeElement) return;
  if (!sessionPreviewAnchor.contains(event.target)) hideSessionPreview();
});

// Restore the same control in a keyed row, even when sorting moved the row.
function rowFocus(list, attribute) {
  const active = document.activeElement;
  const row = active?.closest("[" + attribute + "]");
  if (!row || !list.contains(row)) return () => {};
  const id = row.getAttribute(attribute);
  const controls = "button, summary, input, select, a[href]";
  const index = [...row.querySelectorAll(controls)].indexOf(active);
  return () => {
    const next = list.querySelector("[" + attribute + '="' + CSS.escape(id) + '"]');
    const target = index < 0 ? next : next?.querySelectorAll(controls)[index];
    if (!target || target.disabled) return;
    const menu = target.closest("details");
    if (menu && target.tagName !== "SUMMARY") menu.open = true;
    target.focus({ preventScroll: true });
  };
}

function runFailed(outcome) {
  return outcome?.error || ["Run failed", "Run interrupted", "Cancelled"].includes(outcome?.status);
}

function sessionStatus(item) {
  const running = runFor(item.id);
  if (running?.pendingApprovals) return "approval";
  if (running) return "running";
  const outcome = outcomes.get(item.id);
  if (runFailed(outcome)) return "error";
  if (!item.unread) return "";
  return outcome?.status === "Completed" ? "done" : "unread";
}

function updateBeacon() {
  const approval = Number($("approval-count").textContent) || [...runs.values()].some(view => view.pendingApprovals);
  const failed = currentView.error || [...runs.values()].some(view => view.error) || [...outcomes.values()].some(runFailed);
  const running = runs.size || Number($("run-count").textContent);
  shell.querySelector(".titlebar").dataset.beacon = approval ? "approval" : failed ? "error" : running ? "running" : "idle";
}

function renderSessions() {
  const scrollTop = $("sessions").scrollTop;
  const focused = document.activeElement;
  const hadFocus = $("sessions").contains(focused);
  const focusedGroup = focused?.closest(".session-group")?.dataset.group;
  const restore = rowFocus($("sessions"), "data-session-id");
  const previewId = sessionPreviewAnchor?.closest(".session-row")?.dataset.sessionId;
  hideSessionPreview();
  const { query, pinned, unread, archived } = chatFilters();
  // Give immediate feedback while the server searches beyond the first page.
  const words = query.toLowerCase().split(/\s+/);
  const items = state.sessions.filter(item => {
    if ((pinned && !item.pinned) || (unread && !item.unread) || archived !== Boolean(item.archived)) return false;
    if (sidebarMatches) return sidebarMatches.has(item.id);
    const text = [item.title, item.id, ...(item.tags ?? []), item.preview?.firstPrompt, item.preview?.lastMessage].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
  const groups = new Map(["Needs you", "Running", "Unread", "Pinned", "Today", "Yesterday", "Earlier", "Archived"]
    .map(name => [name, []]));
  const now = Date.now();
  const day = new Date(now);
  const today = day.setHours(0, 0, 0, 0);
  const yesterday = day.setDate(day.getDate() - 1);
  for (const item of items) {
    const status = sessionStatus(item);
    const updated = Date.parse(item.updatedAt);
    const name = archived ? "Archived" : status === "approval" ? "Needs you" : status === "running" ? "Running"
      : item.unread ? "Unread" : item.pinned ? "Pinned" : updated >= today ? "Today" : updated >= yesterday ? "Yesterday" : "Earlier";
    const row = el("div", undefined, "session-row");
    row.dataset.sessionId = item.id;
    const open = button("", () => {
      rememberSearch();
      void openSession(item.id);
    }, "session");
    const minutes = Math.max(0, Math.floor((now - updated) / 60000));
    const time = el("small", !Number.isFinite(updated) ? "—" : minutes < 1 ? "now" : minutes < 60 ? minutes + "m" : minutes < 1440 ?
      Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d");
    if (Number.isFinite(updated)) time.title = new Date(updated).toLocaleString();
    const run = runFor(item.id);
    const count = run && helpersOf(run).length;
    const workers = count ? count + (count === 1 ? " helper" : " helpers") : "";
    if (workers) {
      time.className = "session-helpers";
      time.textContent = workers;
    }
    const title = el("span", displayText(item.title || "New chat"));
    if (item.worktree) {
      const badge = el("strong", undefined, "worktree-badge");
      worktreeBadge(badge, item.worktree);
      title.append(badge);
    }
    open.append(title, time);
    if (item.pinned) open.prepend(icon("pin"));
    if (status) {
      row.dataset.status = status;
      const label = { approval: "Approval needed", running: "Running", unread: "Unread", error: "Run failed or stopped", done: "Completed · Unread" };
      open.setAttribute("aria-label", [label[status], workers, displayText(item.title || "New chat")].filter(Boolean).join(" · "));
    }
    if (status === "unread") row.classList.add("unread");
    if (state.session?.id === item.id) row.setAttribute("aria-current", "true");
    if (item.parentSessionId) open.prepend(icon("fork"));
    open.addEventListener("mouseenter", () => showSessionPreview(open, item));
    open.addEventListener("mouseleave", hideSessionPreview);
    open.addEventListener("focus", () => showSessionPreview(open, item));
    open.addEventListener("blur", hideSessionPreview);
    open.disabled = navigationLocked();
    if (status === "approval") row.classList.add("awaiting");
    if (status === "approval" || status === "running") row.classList.add("running");
    row.append(open, sessionMenu(item));
    groups.get(name).push(row);
  }
  const previous = new Map([...$("sessions").querySelectorAll(".session-group")].map(group => [group.dataset.group, group]));
  const sections = [];
  for (const [name, rows] of groups) {
    if (!rows.length) continue;
    const group = el("details", undefined, "session-group");
    group.dataset.group = name;
    group.open = Boolean(query || pinned || unread || archived || name === "Needs you" || name === "Running"
      || (previous.get(name)?.open ?? name !== "Earlier"));
    group.toggleAttribute("data-expanded", Boolean(previous.get(name)?.hasAttribute("data-expanded")));
    const heading = el("summary", name);
    heading.append(el("small", rows.length));
    group.append(heading, ...rows);
    if (name === "Unread" && rows.length > 5 && !query && !unread && !previous.get(name)?.hasAttribute("data-expanded")) {
      const extra = rows.slice(5);
      for (const row of extra) row.hidden = true;
      const more = button("+" + extra.length + " more", () => {
        group.setAttribute("data-expanded", "");
        for (const row of extra) row.hidden = false;
        more.remove();
        extra[0].querySelector(".session").focus();
      }, "quiet-button show-all");
      group.append(more);
    }
    sections.push(group);
  }
  $("sessions").replaceChildren(...sections);
  updateBeacon();
  if (state.moreThreads) $("sessions").append(button("Browse all chats…", threads.picker, "quiet-button"));
  if (!items.length) $("sessions").append(el("p", query || pinned || unread || archived ? "No matching chats." : "No conversations yet.", "muted"));
  const selected = state.sessions.find(item => item.id === state.session?.id) ?? state.session;
  if (selected) renderChatMenu($("chat-actions").querySelector(".action-menu"), selected, true);
  syncSessionControls(state.busy || state.operation, navigationLocked());
  restore();
  if (hadFocus && document.activeElement === document.body) {
    const group = sections.find(section => section.dataset.group === focusedGroup);
    const more = focused.matches(".show-all") && group?.querySelector(".show-all");
    (more || group?.querySelector("summary") || $("sessions")).focus({ preventScroll: true });
  }
  $("sessions").scrollTop = scrollTop;
  // Background refreshes keep an open preview, and restoring focus must not reopen a dismissed one.
  hideSessionPreview();
  const previewed = previewId && items.find(item => item.id === previewId);
  const anchor = previewed && $("sessions").querySelector(`[data-session-id="${CSS.escape(previewId)}"] .session`);
  if (anchor?.getClientRects().length) showSessionPreview(anchor, previewed);
}

function sessionMenu(item) {
  const menu = el("details", undefined, "session-menu");
  const summary = el("summary", undefined, "kebab");
  summary.title = "Chat options";
  summary.setAttribute("aria-label", `Options for ${displayText(item.title || "New chat")}`);
  summary.append(icon("kebab"));
  const body = el("div", undefined, "action-menu");
  const place = () => {
    // The chat list scrolls, so anchor the open menu to the viewport instead of the row.
    if (!menu.open) {
      body.style.position = "";
      body.style.inset = "";
      return;
    }
    const rect = summary.getBoundingClientRect();
    body.style.position = "fixed";
    body.style.top = `${rect.bottom + 4}px`;
    body.style.right = "auto";
    body.style.left = `${Math.max(8, Math.min(rect.right - body.offsetWidth, window.innerWidth - body.offsetWidth - 8))}px`;
    if (rect.bottom + body.offsetHeight + 8 > window.innerHeight) {
      body.style.top = `${Math.max(8, rect.top - body.offsetHeight - 4)}px`;
    }
  };
  summary.addEventListener("click", () => {
    for (const other of document.querySelectorAll("details.session-menu[open], details.artifact-menu[open]")) {
      if (other !== menu) other.open = false;
    }
    requestAnimationFrame(place);
  });
  renderChatMenu(body, item);
  menu.append(summary, body);
  menu.addEventListener("toggle", place);
  trackDisclosure(menu);
  return menu;
}

function chatMenuAction(control, action) {
  control.onclick = () => {
    const menu = control.closest("details");
    menu.open = false;
    menu.querySelector("summary").focus({ preventScroll: true });
    action();
  };
}

function renderChatMenu(body, item, header = false) {
  const focused = body.contains(document.activeElement) ? document.activeElement : null;
  const entries = [];
  function add(id, label, action, symbol, runSafe = false, hint = "") {
    const control = (header && body.querySelector("#" + id)) || button(label);
    if (!control.querySelector("svg")) control.prepend(icon(symbol));
    if (hint) control.title = hint;
    control.dataset.chatAction = id;
    control.dataset.sessionControl = "";
    if (runSafe) control.dataset.runSafe = "";
    if (id === "delete") {
      control.dataset.deleteChat = item.id;
      control.classList.add("danger");
    }
    chatMenuAction(control, action);
    entries.push(control);
  }
  add("rename", "Rename chat", () => renameSession(item), "edit", true);
  add("thread-manage", "Chat details", () => threads.manage(item.id), "chat", true, "Tags, usage and chat actions");
  // Applies to every chat, so it is no chat action and only in the header.
  if (header) entries.push(detailControl);
  add("usage-open", "View usage", () => item.id === state.session?.id ? showUsage() : threads.usage(item.id), "usage", true);
  add("pin-chat", item.pinned ? "Unpin chat" : "Pin chat", async () => {
    try {
      await threads.api("/api/threads/" + encodeURIComponent(item.id), "PATCH", { pinned: !item.pinned });
      await refreshSessions();
    } catch (error) { notice(error.message); }
  }, "pin");
  add("read-chat", item.unread ? "Mark read" : "Mark unread", () =>
    threads.markRead(item.id, !item.unread).catch(error => notice(error.message)), "check");
  if ((item.runtime ?? state.session?.runtime) === "penguin") add("fork-chat", "Fork chat", () => threads.manage(item.id, "fork"), "fork");
  add("export", "Export Markdown", () => downloadSession(item.id), "download", true);
  if (state.boot?.capabilities?.openWorkspaceFolder) {
    add("workspace-folder", "Open workspace folder", () => openWorkspaceFolder(item.id), "folder");
  }
  add("archive-chat", item.archived ? "Restore chat" : "Archive chat", () => threads.manage(item.id, "archive"), "archive");
  if (item.worktree && !item.worktree.missing) {
    add("remove-worktree", "Remove worktree…", () => removeWorktree(item), "fork");
  }
  add("delete", "Delete chat", () => threads.manage(item.id, "delete"), "trash");
  body.replaceChildren(...entries);
  if (focused) entries.find(control => control === focused ||
    (focused.dataset.chatAction && control.dataset.chatAction === focused.dataset.chatAction))?.focus({ preventScroll: true });
}

function renameSession(item) {
  const name = field("Chat name", "title", item.title === "New chat" ? "" : displayText(item.title), { required: true, placeholder: "New chat" });
  name.lastElementChild.maxLength = 100;
  modal("Rename chat", "Save name", async (form) => {
    const title = form.get("title").trim();
    await request(`/api/sessions/${item.id}`, "PATCH", { title });
    item.title = title;
    if (state.session?.id === item.id) {
      state.session.title = title;
      state.session.renamed = true;
      updateRoute();
    }
    renderSessions();
  }, [name]);
}

async function openWorkspaceFolder(id) {
  try { await request(`/api/sessions/${id}/open-workspace`, "POST", {}); }
  catch (error) { notice(error.message); }
}

function recentItems(key) {
  try {
    const items = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(items)) return items.slice(0, 8);
  } catch { /* Local history is optional. */ }
  return [];
}

function saveRecent(key, items) {
  try { localStorage.setItem(key, JSON.stringify(items.slice(0, 8))); } catch { /* Private window. */ }
}

// Chat recents persist only the id and title, and disappear once the chat is gone.
function cleanPaletteRecents(key, sessions) {
  const stored = recentItems(key);
  const chatIds = new Set(sessions.map(item => item.id));
  let changed = false;
  const cleaned = [];
  for (const entry of stored) {
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!id.startsWith("chat:")) {
      cleaned.push(entry);
      continue;
    }
    const label = typeof entry?.label === "string" ? entry.label : "";
    const valid = chatIds.has(id.slice(5)) && label && Object.keys(entry).every(name => name === "id" || name === "label");
    if (!valid) changed = true;
    if (!chatIds.has(id.slice(5)) || !label) continue;
    cleaned.push(valid ? entry : { id, label });
  }
  if (changed) saveRecent(key, cleaned);
  return cleaned;
}

const filterButtons = [...$("chat-filters").querySelectorAll("[data-filter]")];
function chatFilters() {
  const filters = { query: $("search").value.trim() };
  for (const control of filterButtons) filters[control.dataset.filter] = control.ariaPressed === "true";
  return filters;
}

function rememberSearch(save = true) {
  const key = "penguin-search:" + activeProject()?.id;
  const query = $("search").value.trim();
  const items = recentItems(key).filter(item => typeof item === "string");
  if (save && query && displayText(query) === query && items[0] !== query) {
    const next = [query, ...items.filter(item => item !== query)].slice(0, 8);
    saveRecent(key, next);
    items.splice(0, items.length, ...next);
  }
  $("recent-searches").replaceChildren(...items.map(item => new Option(item, item)));
}

let sidebarRequest = 0, sidebarTimer, sidebarMatches;
let baseSessions = [], sessionsLoaded = false, refreshCommandPalette = () => {};
function searchSidebar(delay = 150) {
  clearTimeout(sidebarTimer);
  sidebarRequest++;
  sidebarMatches = null;
  state.sessions = baseSessions;
  renderSessions();
  sidebarTimer = setTimeout(() => refreshSessions(true).catch(error => notice(error.message)), delay);
}

async function refreshSessions(searchOnly = false) {
  clearTimeout(sidebarTimer);
  const generation = ++sidebarRequest;
  const id = activeProject()?.id;
  const { query, pinned, unread, archived } = chatFilters();
  const params = new URLSearchParams({ limit: 100, projectId: id });
  const all = "/api/threads?" + params;
  if (query) params.set("query", query);
  if (pinned) params.set("pinned", "true");
  if (unread) params.set("unread", "true");
  if (archived) params.set("archived", "only");
  const filtered = query || pinned || unread || archived;
  let page, base;
  try {
    [page, base] = await Promise.all([
      id ? threads.api("/api/threads?" + params) : { items: [] },
      id && filtered && !searchOnly ? threads.api(all) : null,
    ]);
  } catch (error) {
    if (generation !== sidebarRequest) return;
    throw error;
  }
  if (generation !== sidebarRequest || id !== activeProject()?.id) return;
  if (!filtered || base) baseSessions = (base ?? page).items;
  sidebarMatches = filtered ? new Set(page.items.map(item => item.id)) : null;
  // Preserve the unfiltered context for branch links, mentions and read updates.
  state.sessions = filtered ? [...page.items, ...baseSessions.filter(item => !sidebarMatches.has(item.id))] : baseSessions;
  sessionsLoaded = true;
  if (id) cleanPaletteRecents("penguin-palette:" + id, state.sessions);
  refreshCommandPalette();
  state.moreThreads = Boolean(page.nextCursor);
  renderSessions();
  renderBranchOrigin();
}

function copyButton(text, label = "Copy") {
  const copy = button(label, async () => {
    const value = typeof text === "function" ? text() : text;
    try {
      if (window.penguinDesktop) await window.penguinDesktop.copyCode(value);
      else await navigator.clipboard.writeText(value);
      copy.textContent = "Copied";
      setTimeout(() => { copy.textContent = label; }, 1200);
    } catch { notice("Select the text to copy it manually."); }
  });
  return copy;
}

const allowedTags = new Set("P BR H1 H2 H3 H4 H5 H6 UL OL LI BLOCKQUOTE HR PRE CODE EM STRONG DEL TABLE THEAD TBODY TR TH TD A".split(" "));
const languageMarks = new Map([
  ["javascript", ["JS", "JavaScript", "javascript"]], ["typescript", ["TS", "TypeScript", "typescript"]],
  ["python", ["Py", "Python", "python"]], ["bash", [">_", "Bash", "terminal"]], ["shell", [">_", "Shell", "terminal"]],
  ["json", ["{}", "JSON", "json"]], ["markdown", ["M↓", "Markdown", "markdown"]],
  ["css", ["#", "CSS"]], ["xml", ["<>", "XML"]], ["html", ["<>", "HTML"]],
  ["rust", ["Rs", "Rust", "rust"]], ["go", ["Go", "Go"]], ["sql", ["DB", "SQL"]],
]);
function codeLabel(language) {
  const name = language?.toLowerCase();
  const canonical = { __proto__: null, js: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
    py: "python", sh: "bash", md: "markdown" }[name] ?? name;
  const [mark, title, symbol] = languageMarks.get(canonical) ?? ["</>", hljs.getLanguage(name || "")?.name || language || "Code"];
  const label = el("span", title, "code-language");
  if (symbol) label.prepend(icon(symbol));
  label.dataset.mark = mark;
  label.dataset.language = canonical || "plain";
  return label;
}

function setDocumentMode(card, showRaw) {
  if (!card) return;
  card.querySelector(":scope > .markdown").hidden = showRaw;
  card.querySelector(":scope > .markdown-source").hidden = !showRaw;
  const [formatted, raw] = card.querySelectorAll(":scope > .markdown-header .markdown-modes button");
  formatted.setAttribute("aria-pressed", String(!showRaw));
  raw.setAttribute("aria-pressed", String(showRaw));
}

/** Positions of the Markdown surfaces in `root` that currently show their source. */
function rawCardIndexes(root) {
  return [...root.querySelectorAll(".markdown-card")]
    .flatMap((card, index) => card.querySelector(":scope > .markdown").hidden ? [index] : []);
}

function restoreRawCards(root, indexes) {
  const cards = root.querySelectorAll(".markdown-card");
  for (const index of indexes ?? []) setDocumentMode(cards[index], true);
}

function markdownCard() {
  const card = el("section", undefined, "markdown-card");
  card.setAttribute("aria-label", "Markdown document");
  const header = el("header", undefined, "markdown-header");
  const title = el("strong", "Markdown", "markdown-title");
  title.prepend(icon("markdown"));
  const body = el("div", undefined, "markdown");
  const raw = el("pre", undefined, "markdown-source");
  const group = el("div", undefined, "markdown-modes");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Document view");
  for (const [label, symbol, showRaw] of [["Formatted", "file", false], ["Raw", "raw", true]]) {
    const control = button(undefined, () => setDocumentMode(card, showRaw), "msg-action");
    control.title = label;
    control.setAttribute("aria-label", label);
    control.append(icon(symbol));
    group.append(control);
  }
  // Read the latest source even when the response is still streaming.
  header.append(title, group, copyIcon(() => raw.textContent, "Copy Markdown"));
  card.append(header, body, raw);
  setDocumentMode(card, false);
  return card;
}

// Show leading YAML front matter (as in SKILL.md) as a YAML panel instead of
// letting its closing `---` turn the last field into a setext heading.
function frontMatterAsCode(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return source;
  const longest = Math.max(0, ...Array.from(match[1].matchAll(/`+/g), run => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}yaml\n${match[1]}\n${fence}\n\n${source.slice(match[0].length)}`;
}

/** Fill a Markdown surface with one fenced document; unchanged sources keep their DOM. */
function fillMarkdownCard(card, source, streaming = false, scope) {
  const raw = card.querySelector(":scope > .markdown-source");
  if (raw.textContent === source && card.querySelector(":scope > .markdown").hasChildNodes()) return;
  card.querySelector(":scope > .markdown").replaceChildren(...renderMarkdown(marked.lexer(frontMatterAsCode(source)), streaming, scope).childNodes);
  raw.textContent = source;
}

function codeOnly(tokens) {
  return tokens.some(token => token.type === "code") &&
    tokens.every(token => token.type === "code" || token.type === "space");
}

function standaloneCode(tokens, streaming = false, scope) {
  const blocks = renderMarkdown(tokens, streaming, scope);
  blocks.className = "standalone-code";
  return blocks;
}

// Plain prose stays literal text. Any block structure, inline formatting or
// explicit link renders as Markdown in the ordinary chat layout. GFM's
// implicit URL links do not count.
function markdownKind(tokens) {
  if (codeOnly(tokens)) return "code";
  const formatted = tokens.some(token => {
    if (token.type === "space") return false;
    if (token.type !== "paragraph") return true;
    return token.tokens.some(part => part.type === "link"
      ? part.raw.startsWith("[") || part.raw.startsWith("<")
      : ["strong", "em", "del", "codespan", "br", "image"].includes(part.type));
  });
  return formatted ? "markdown" : "plain";
}

function proseBody(tokens, text, streaming, scope) {
  const kind = markdownKind(tokens);
  if (kind === "code") return standaloneCode(tokens, streaming, scope);
  return linkify(kind === "plain" ? el("div", text, "chat-text") : renderMarkdown(tokens, streaming, scope), icon);
}

/** Only an explicit ```markdown or ```md fence is a document; nothing else is. */
function isMarkdownFence(token) {
  return token.type === "code" && /^(md|markdown)$/i.test(token.lang?.trim().split(/\s+/)[0] ?? "");
}

/** Split assistant tokens into prose runs and Markdown fences, in order. */
function chatSegments(tokens) {
  const segments = [];
  let prose = [];
  const flush = () => {
    if (prose.some(token => token.type !== "space")) segments.push({ prose });
    prose = [];
  };
  for (const token of tokens) {
    if (isMarkdownFence(token)) {
      flush();
      segments.push({ fence: token });
    } else prose.push(token);
  }
  flush();
  return segments;
}

function renderChatContent(container, text, assistant, streaming = false, messageKey) {
  // All segments of one message share a fence counter, including embedded documents.
  const scope = messageKey && { messageKey, index: 0 };
  const tokens = marked.lexer(text);
  const segments = assistant ? chatSegments(tokens) : [];
  if (!segments.some(segment => segment.fence)) {
    const body = proseBody(tokens, assistant ? text.trimEnd() : text, streaming, scope);
    if (streaming) container.replaceChildren(body);
    else container.append(body);
    return;
  }

  // Each fenced document gets its own surface. Prose before, between and
  // after them stays in the ordinary chat layout.
  const reuse = streaming ? [...container.querySelectorAll(":scope > .markdown-card")] : [];
  const nodes = segments.map(segment => {
    if (segment.fence) {
      const card = reuse.shift() ?? markdownCard();
      fillMarkdownCard(card, segment.fence.text, streaming, scope);
      return card;
    }
    const node = proseBody(segment.prose, segment.prose.map(token => token.raw).join("").trim(), streaming, scope);
    node.classList.add("document-prose");
    return node;
  });
  if (!streaming) {
    container.append(...nodes);
    return;
  }
  // Keep existing surfaces in place so their mode, focus and selection
  // survive streaming updates; replace only the prose around them.
  const keep = new Set(nodes);
  for (const child of [...container.childNodes]) if (!keep.has(child)) child.remove();
  let cursor = container.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else container.insertBefore(node, cursor);
  }
}

function markdown(text) {
  return renderMarkdown(marked.lexer(text));
}

// Rebuild line spans from the highlighter DOM. Multi-line tokens keep their
// classes across newlines, and neither the gutter nor the toolbar enters Copy.
// Fences without a language are guessed among common grammars. A weak guess
// (command output, prose, short snippets) stays plain.
const AUTO_LANGUAGES = ["bash", "javascript", "typescript", "python", "json", "yaml", "css", "xml", "sql", "rust", "go",
  "java", "c", "cpp", "csharp", "php", "ruby", "diff", "ini"];
const AUTO_MIN_RELEVANCE = 4;
function codeLines(text, language, kind) {
  const code = el("code");
  const source = el("code", text);
  if (kind === "code" && language && text.length < 100000 && hljs.getLanguage(language))
    source.innerHTML = hljs.highlight(text, { language, ignoreIllegals: true }).value;
  else if (kind === "code" && !language && text.length < 20000) {
    const guess = hljs.highlightAuto(text, AUTO_LANGUAGES);
    if (guess.language && guess.relevance >= AUTO_MIN_RELEVANCE) source.innerHTML = guess.value;
  }
  let line = el("span", undefined, "code-line");
  code.append(line);
  function visit(node, classes) {
    if (node.nodeType !== Node.TEXT_NODE) {
      for (const child of node.childNodes) visit(child, [classes, node.className].filter(Boolean).join(" "));
      return;
    }
    node.data.split("\n").forEach((value, index) => {
      if (index) {
        line = el("span", undefined, "code-line");
        code.append("\n", line);
      }
      if (value) line.append(classes ? el("span", value, classes) : value);
    });
  }
  visit(source, "");
  if (kind === "diff") {
    let row = 1, removed = 0, headers = 0;
    for (const item of code.children) {
      const value = item.textContent;
      const prefix = value[0];
      // "--- a/file" and "+++ b/file" name the files. Alone, either is a change.
      if (value.startsWith("--- ") && item.nextElementSibling?.textContent.startsWith("+++ ")) headers = 2;
      const side = headers-- > 0 || value.startsWith("@@") ? "meta" : prefix === "+" ? "add" : prefix === "-" ? "remove" : "both";
      item.dataset.side = side;
      if (side === "remove") removed++;
      else if (side !== "add") removed = 0;
      const paired = side === "add" && removed;
      item.style.setProperty("--diff-row", paired ? row - removed : row);
      if (paired) removed--;
      else row++;
    }
  }
  return code;
}

// The transcript is rebuilt when a run ends. Keep what the reader changed.
const codeViews = new Map();
try { for (const entry of JSON.parse(sessionStorage.getItem("penguin.codeViews") || "[]")) codeViews.set(...entry); } catch { /* Private window. */ }
function codeView(text, info, occurrence) {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash, 31) + text.charCodeAt(i) | 0;
  const legacy = [state.session?.id, info, text.length, hash].join(":");
  const key = occurrence ? legacy + ":" + occurrence : legacy;
  return { ...(codeViews.get(key) ?? codeViews.get(legacy)), save(change) {
    Object.assign(this, change);
    codeViews.delete(key);
    codeViews.set(key, { wrap: this.wrap, split: this.split, collapsed: this.collapsed, height: this.height });
    if (codeViews.size > 200) codeViews.delete(codeViews.keys().next().value);
    try { sessionStorage.setItem("penguin.codeViews", JSON.stringify([...codeViews])); } catch { /* This window only. */ }
  } };
}

// Keep terminal colors while showing only the first lines of an output.
function firstLines(nodes, count) {
  const lines = [];
  for (const node of nodes) {
    const copy = node.cloneNode(true);
    const parts = copy.textContent.split("\n");
    lines.push(copy);
    if (parts.length > count) {
      copy.textContent = parts.slice(0, count).join("\n");
      break;
    }
    count -= parts.length - 1;
  }
  return lines;
}

function codeWindow(raw, info = "", streaming = false, output, occurrence) {
  const text = output ? raw.replace(/\n$/, "") : raw;
  const [first, second] = info.trim().split(/\s+/);
  const title = /^(?:file|path)=/.test(first) || first.includes(".") ? first : second;
  const target = title ?? (/^(diff|patch)$/i.test(first) && /^\+\+\+ (?:b\/)?([^\s]+)/m.exec(text)?.[1]);
  const path = target && target.replace(/^(?:file|path)=/, "").replace(/^["']|["']$/g, "");
  const filename = path && /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.[\w-]+$/.test(path) ? path : "";
  const language = (title === first ? filename.split(".").pop() : first).toLowerCase();
  const lines = text.split("\n");
  const diff = ["diff", "patch"].includes(language) || (!language && lines.some(line => /^[+-]/.test(line)) &&
    lines.every(line => !line || /^(?:[+ -]|@@)/.test(line)));
  const kind = output ? language : diff ? "diff" : ["log", "output"].includes(language) ? language : "code";
  const block = el("div", undefined, "code-block shard");
  Object.assign(block.dataset, { kind, language, state: streaming ? "streaming" : "ready" });
  const head = el("div", undefined, "code-head");
  head.append(codeLabel(language || (kind === "code" ? "" : kind)));
  if (filename) head.append(el("span", filename, "code-title"));
  head.append(el("span", streaming ? "Writing…" : lines.length + (lines.length === 1 ? " line" : " lines"), "code-meta"));
  const actions = el("div", undefined, "code-actions");
  actions.setAttribute("role", "group");
  actions.ariaLabel = "Code actions";
  head.append(actions);
  const pre = output ?? el("pre");
  pre.classList.add("code-viewport");
  pre.tabIndex = 0;
  pre.setAttribute("role", "region");
  pre.ariaLabel = filename || language || kind;
  block.append(head, pre);
  const copy = copyIcon(() => raw, "Copy code");
  copy.dataset.codeAction = "copy";
  actions.append(copy);
  function setActionIcon(control, glyph, label) {
    control.replaceChildren(icon(glyph));
    control.title = label;
    control.setAttribute("aria-label", label);
  }
  function action(name, label, handler) {
    const control = button(undefined, handler, "quiet-button");
    setActionIcon(control, ({ open: "workbench", run: "terminal", collapse: "up" })[name] ?? name, label);
    control.dataset.codeAction = name;
    actions.append(control);
    return control;
  }
  const view = codeView(streaming ? "" : text, info, occurrence);
  function toggle(name, label, yes, no, key, initial = false) {
    const control = action(name, label, () => {
      view.save({ [key]: !view[key] });
      set();
    });
    function set() {
      block.dataset[name] = view[key] ? yes : no;
      control.setAttribute("aria-pressed", String(view[key]));
    }
    view[key] ??= initial;
    set();
  }
  toggle("wrap", "Wrap long lines", "on", "off", "wrap", ["log", "output"].includes(kind));
  if (streaming) {
    block.dataset.collapsed = "false";
    pre.append(el("code", text));
    return block;
  }
  if (kind === "diff") toggle("diff", "Show diff side by side", "split", "unified", "split");
  if (filename) action("open", "Open in Files", () => workbench.openFile(filename));
  if (!output && !["log", "output"].includes(kind)) {
    const insert = run => {
      if (codeComposer.open || state.picking || $("dialog").open) return notice("Finish the current edit first.", "warning");
      if (run) {
        const owner = composerKey();
        modal("Review shell command", "Insert run request", () => {
          if (owner !== composerKey()) throw new Error("Chat changed. Review the command again.");
          const input = $("prompt");
          const fence = safeFenceFor(text);
          const request = "\nRun this command in the project workspace:\n" + fence + language + "\n" + text + "\n" + fence + "\n";
          if (input.value.length + request.length > input.maxLength) throw new Error("Shorten the message first.");
          input.setRangeText(request, input.value.length, input.value.length, "end");
          syncDraft();
          $("dialog").addEventListener("close", () => focusComposer(), { once: true });
        }, [el("pre", text)], [activeProject()?.workspace, activePermissionPreset(), "Review and send from the composer."].filter(Boolean).join(" · "));
      } else {
        openCodeComposer({ initialCode: text, lang: language });
        insertCodeBlock();
      }
    };
    action("insert", "Insert into message", () => insert(false));
    if (["bash", "sh", "shell", "zsh"].includes(language)) action("run", "Review command before inserting a run request", () => insert(true));
  }
  const grip = el("div", undefined, "code-resize");
  grip.tabIndex = 0;
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-orientation", "horizontal");
  grip.ariaLabel = "Resize code block";
  block.append(grip);
  const describeGrip = height => {
    grip.setAttribute("aria-valuenow", Math.round(height));
    grip.setAttribute("aria-valuemin", "64");
    grip.setAttribute("aria-valuemax", Math.round(innerHeight * 0.7));
  };
  const resize = height => {
    const value = Math.max(64, Math.min(innerHeight * 0.7, height));
    pre.style.height = value + "px";
    describeGrip(value);
  };
  const saveHeight = () => view.save({ height: parseFloat(pre.style.height) || undefined });
  grip.title = "Drag to resize. Double-click to reset.";
  grip.onfocus = () => describeGrip(pre.offsetHeight);
  grip.onpointerdown = event => {
    grip.setPointerCapture(event.pointerId);
    const start = pre.offsetHeight - event.clientY;
    grip.onpointermove = move => resize(start + move.clientY);
  };
  grip.onlostpointercapture = () => {
    grip.onpointermove = null;
    saveHeight();
  };
  grip.ondblclick = () => {
    pre.style.height = "";
    saveHeight();
  };
  grip.onkeydown = event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    resize(pre.offsetHeight + (event.key === "ArrowUp" ? -24 : 24));
    saveHeight();
  };
  const outputNodes = output ? [...pre.childNodes] : [];
  let collapse;
  function setCollapsed(collapsed) {
    view.save({ collapsed });
    display(collapsed);
  }
  const more = button("", () => {
    setCollapsed(false);
    // This button is now hidden. Continue in the code it revealed.
    pre.focus({ preventScroll: true });
  }, "quiet-button code-foot");
  more.dataset.codeAction = "expand";
  if (lines.length >= 12) {
    collapse = action("collapse", "Collapse", () => setCollapsed(block.dataset.collapsed !== "true"));
    block.append(more);
  }
  function display(collapsed) {
    block.dataset.collapsed = String(collapsed);
    const visible = collapsed ? (lines.length > 24 ? 24 : 1) : lines.length;
    grip.hidden = collapsed;
    more.hidden = !collapsed;
    pre.style.height = !collapsed && view.height ? view.height + "px" : "";
    if (collapse) {
      setActionIcon(collapse, collapsed ? "down" : "up", collapsed ? "Expand code" : "Collapse code");
      collapse.setAttribute("aria-expanded", String(!collapsed));
      more.textContent = "Show " + (lines.length - visible) + " more lines";
    }
    if (!output) pre.replaceChildren(codeLines(collapsed ? lines.slice(0, visible).join("\n") : text, language, kind));
    else if (collapsed) pre.replaceChildren(...firstLines(outputNodes, visible));
    else pre.replaceChildren(...outputNodes);
  }
  display(lines.length >= 12 && (view.collapsed ?? lines.length > 24));
  return block;
}

function renderMarkdown(tokens, streaming = false, scope) {
  const body = el("div", undefined, "markdown");
  const fences = [];
  let codeIndex = 0;
  const local = Object.create(renderer);
  local.code = token => {
    fences.push(token);
    return "<pre><code></code></pre>";
  };
  const documentFragment = new DOMParser().parseFromString(marked.parser(tokens, { renderer: local }), "text/html").body;
  function clean(source) {
    if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.textContent);
    if (!allowedTags.has(source.tagName)) return document.createTextNode(source.getAttribute?.("alt") ?? source.textContent);
    if (source.tagName === "PRE" && source.firstElementChild?.tagName === "CODE") {
      const token = fences[codeIndex++];
      return codeWindow(token.text, token.lang, streaming, undefined, scope && scope.messageKey + ":" + scope.index++);
    }
    const node = el(source.tagName.toLowerCase());
    if (source.tagName === "A") {
      const link = source.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(link)) {
        node.href = link;
        node.target = "_blank";
        node.rel = "noopener noreferrer";
      }
    }
    if (source.tagName === "OL" && /^\d+$/.test(source.getAttribute("start") ?? "")) node.start = +source.getAttribute("start");
    node.append(...Array.from(source.childNodes, clean));
    return node;
  }
  body.append(...Array.from(documentFragment.childNodes, clean));
  return body;
}

function activity(label, value, error = false) {
  const item = el("details", undefined, "activity");
  if (error) item.dataset.error = "";
  item.append(el("summary", label), el("pre", pretty(value) ?? ""));
  return item;
}

// Only use a known grammar. Preserve the literal command for selection and copying.
function toolText(tag, text, language, cls) {
  const node = el(tag, text, cls);
  if (typeof text !== "string" || text.length > 24000) return node;
  if (!language && /^\s*[[{]/.test(text)) {
    try { JSON.parse(text); language = "json"; } catch { /* ordinary output */ }
  }
  if (language && hljs.getLanguage(language)) {
    node.innerHTML = hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } else if (tag === "pre" && /error|fail|fatal|warn|pass|success|ok|✔|✖/i.test(text)) {
    const lines = text.split("\n");
    if (lines.length > 500) return node;
    const fragment = document.createDocumentFragment();
    for (const [index, line] of lines.entries()) {
      if (index) fragment.append("\n");
      const status = /^\s*(?:\[)?(error|failed?|fatal|warn(?:ing)?|pass(?:ed)?|success|ok|✔|✖)(?=[\s:\]]|$)/i.exec(line)?.[1];
      if (!status) fragment.append(line);
      else fragment.append(el("span", line, /^warn/i.test(status) ? "ansi-3" : /^(error|fail|fatal|✖)/i.test(status) ? "ansi-1" : "ansi-2"));
    }
    node.replaceChildren(fragment);
  }
  return node;
}

// Tool streams are untrusted output. Only format standalone fenced code,
// never interpret arbitrary stdout as a document or a collection of links.
function toolResult(text) {
  if (typeof text === "string" && /[\x1b\x9b\x9d]|\r(?!\n)/.test(text)) {
    const pre = ansiOutput(text, el);
    return codeWindow(pre.textContent, "output", false, pre);
  }
  if (typeof text === "string" && /^ {0,3}(?:```|~~~)/m.test(text)) {
    const tokens = marked.lexer(text);
    if (codeOnly(tokens)) {
      const blocks = standaloneCode(tokens);
      blocks.classList.add("tool-result");
      return blocks;
    }
  }
  const pre = toolText("pre", text, undefined, "tool-result");
  return codeWindow(pre.textContent, "output", false, pre);
}

function activityStatus(display) {
  const status = display.subagent?.status;
  return status === "failed" || status === "stopped" ? status : display.status;
}

const workerStates = {
  queued: ["Queued", "details"], running: ["Running", "regenerate"],
  waiting_approval: ["Waiting for approval", "shield"], stopping: ["Stopping", "hand"],
  completed: ["Completed", "check"], failed: ["Failed", "warning"], stopped: ["Stopped", "stop"],
};

function helperWorker(row, elapsed, output) {
  row.className = "helper-worker";
  const heading = row.firstElementChild;
  const title = el("strong");
  const target = el("span", "", "worker-target");
  const background = el("small", "Background", "worker-background");
  const state = el("span", "", "worker-state");
  state.setAttribute("aria-live", "polite");
  const preview = el("span", "", "worker-preview");
  const open = button("Open", () => {
    if (!workbench.activity.openAgent(row.dataset.helperId)) row.open = true;
  }, "quiet-button helper-open-chat");
  const stop = button("Stop", () => void stopHelper(row.dataset.helperId), "quiet-button worker-stop");
  const identity = el("span", "", "worker-identity");
  identity.append(title, background, target);
  heading.replaceChildren(icon("reason"), identity, state, elapsed, open, stop, preview);
  return agent => {
    row.dataset.helperId = agent.id;
    const live = agent.status === "running";
    const phase = live ? agent.state ?? "running" : agent.status;
    const [label, symbol] = workerStates[phase] ?? workerStates.running;
    if (state.textContent !== label) state.replaceChildren(icon(symbol), label);
    row.dataset.state = phase;
    row.dataset.lifecycle = toolLifecycle(phase);
    const logo = modelFamilyLogo(agent.model, agent.name, agent.runtime || "penguin");
    if (heading.firstElementChild.dataset.runtimeId !== logo) heading.firstElementChild.replaceWith(runtimeLogo(logo));
    if (title.textContent !== agent.name) title.textContent = title.title = agent.name;
    const model = [agent.model || agent.runtimeLabel || agent.runtime, agent.effort].filter(Boolean).join(" · ");
    if (target.textContent !== model) target.textContent = target.title = model;
    background.hidden = !agent.background;
    open.ariaLabel = "Open subagent " + agent.name;
    stop.ariaLabel = "Stop subagent " + agent.name;
    if (document.activeElement === stop && (!live || !agent.canStop || phase === "stopping")) open.focus({ preventScroll: true });
    stop.hidden = !live || !agent.canStop;
    stop.disabled = phase === "stopping";
    const latest = agent.entries?.at(-1);
    const progress = agent.activity === "writing" ? latest?.text?.slice(-500)
      : latest?.kind === "tool" && agent.activity === latest.name ? latest.display.summary : undefined;
    preview.textContent = (live ? progress || (agent.activity !== "starting" && agent.activity) || agent.task || label
      : agent.error || agent.summary || agent.task || label).replace(/\s+/g, " ").trim();
    const start = typeof agent.startedAt === "number" ? agent.startedAt : Date.parse(agent.startedAt);
    if (live) elapsed.dataset.startedAt = String(Number.isFinite(start) ? start - clockOffset : elapsed.dataset.startedAt ?? Date.now());
    const duration = agent.durationMs ?? elapsedTime(elapsed) ?? (Date.parse(agent.finishedAt) - start);
    elapsed.textContent = formatDuration(Math.max(0, duration)) || elapsed.textContent;
    if (!live) delete elapsed.dataset.startedAt;
    if (!live || !output.childElementCount) output.replaceChildren(helperDetail(el, agent, formatDuration));
    refreshActivity(row, el, icon);
  };
}

function toolActivity(call = {}, activity = currentView.activity) {
  const row = el("details", undefined, "tool-status");
  if (call.id) row.dataset.callId = call.id;
  const name = call.name ?? call.display?.title ?? "Tool";
  const bash = name === "bash";
  const documentTool = name === "artifactWrite" || name === "proposeMemory";
  const screenshot = name === "browserScreenshot" || call.display?.title === "browserScreenshot";
  const status = el("span", "Queued", "tool-state");
  const elapsed = el("small", undefined, "tool-elapsed");
  const tests = el("span", undefined, "test-summary");
  row.open = transcriptDetail === "Verbose";
  row.dataset.lifecycle = "pending";
  const output = el("div", undefined, "tool-output");
  const label = el("span", screenshot ? "Browser screenshot" : bash ? "Bash" : name, "tool-label");
  const badge = el("small", undefined, "tool-server");
  // Draft results carry no title, so a saved call supplies it.
  let documentTitle = documentTool && typeof call.args?.title === "string" ? call.args.title : undefined;
  let summary;
  let args = call.args;
  const fallback = bash ? "command" : /^browser/.test(name) ? "browser" : /mcp/i.test(name) ? "mcp"
    : /grep|glob/.test(name) ? "search" : /read|list/i.test(name) ? "read" : /file|edit|patch|artifact/i.test(name) ? "edit"
      : name === "task" || name === "delegate_task" ? "agent" : "other";
  row.dataset.state = "queued";
  row.dataset.category = row.dataset.repeat = fallback;
  row.append(el("summary"), output);
  row.firstElementChild.append(icon(activityIcons[fallback]), label, badge, tests, status, elapsed, icon("right"));

  // The assistant proposes calls before tool_start. Wait for the safe display
  // before showing arguments. Legacy events without one still have a fallback.
  function describe(input = args) {
    args = input;
    if (documentTool) {
      documentTitle ??= input?.title;
      return;
    }
    output.replaceChildren();
    if (!input || screenshot) return;
    if (bash && input.command) {
      label.replaceChildren(toolText("code", displayText(input.command), "bash"));
    } else {
      const safe = name === "browserFill" ? { ...input, value: "[hidden]" } : input;
      if (name === "grep") label.textContent = ["grep", input.pattern, input.path].filter(Boolean).join(" ");
      output.append(el("h3", "Arguments"), toolText("pre", pretty(safe), "json"));
    }
  }
  function showStreams(streams) {
    const texts = [];
    for (const key of ["stdout", "stderr", "output"]) {
      const stream = streams[key];
      const text = typeof stream === "string" ? stream : stream?.text;
      if (!text) continue;
      texts.push(text);
      const result = toolResult(text);
      (result.querySelector(".tool-result") ?? result).dataset.stream = key;
      output.append(el("h3", key), result);
      if (stream.truncated) output.append(el("small", "Output shortened · " + stream.bytes + " bytes reported"));
    }
    tests.replaceChildren();
    tests.title = "";
    if (row.dataset.category !== "command") return;
    const counts = testSummary(texts.join("\n"));
    if (!counts) return;
    const totals = () => [el("span", counts.passed + " passed", "wb-plus"), " · ",
      el("span", counts.failed + " failed", counts.failed ? "wb-minus" : undefined),
      ...(counts.skipped ? [" · " + counts.skipped + " skipped"] : [])];
    tests.append(...totals());
    tests.title = "Tests · " + tests.textContent;
    const card = el("div", undefined, "test-card");
    card.dataset.result = counts.failed ? "failed" : "passed";
    const numbers = el("span");
    numbers.append(...totals());
    card.append(icon(counts.failed ? "warning" : "check"), el("strong", counts.failed ? "Tests failed" : "Tests passed"), numbers);
    if (Number.isFinite(counts.durationMs)) card.append(el("small", formatDuration(counts.durationMs)));
    output.prepend(card);
  }
  let worker, helper;
  function showHelper(agent) {
    helper = agent;
    worker ??= helperWorker(row, elapsed, output);
    worker(agent);
  }
  function set(text, content, failed = false, detail, durationMs) {
    if (worker) {
      if (helper.status === "running" && ["Stopped", "Interrupted"].includes(text)) {
        showHelper({ ...helper, status: "stopped", error: text });
      }
      return;
    }
    status.textContent = [text, detail].filter(Boolean).join(" · ");
    row.dataset.state = failed ? "failed" : text.toLowerCase();
    const before = row.dataset.lifecycle;
    row.dataset.lifecycle = toolLifecycle(row.dataset.state);
    const spent = elapsedTime(elapsed);
    const { lifecycle } = row.dataset;
    // "Ran npm test" only once it has. A label changes with the state, not on every update.
    const active = ["pending", "running"].includes(lifecycle);
    if (summary && (active || ["pending", "running"].includes(before))) {
      label.textContent = label.title = active ? presentTense(summary) : summary;
    }
    delete elapsed.dataset.elapsedMs;
    if (lifecycle === "running") elapsed.dataset.startedAt ??= String(Date.now() - (spent ?? 0));
    else delete elapsed.dataset.startedAt;
    // Waiting for approval pauses the timer.
    if (lifecycle === "pending" && spent !== undefined) elapsed.dataset.elapsedMs = String(spent);
    elapsed.textContent = formatDuration(durationMs ?? spent ?? (lifecycle === "running" ? 0 : undefined)) || elapsed.textContent;
    if (content !== undefined && !screenshot) {
      const result = output.querySelector(".tool-result");
      if (result) (result.closest(".shard") ?? result).replaceWith(toolResult(pretty(content)));
      else output.append(el("h3", failed ? "Error" : "Result"), toolResult(pretty(content)));
    }
    refreshActivity(row, el, icon);
  }
  function update(display, content) {
    args = undefined;
    const agent = display.subagent;
    if (agent) {
      const id = agent.id || helper?.id || call.id;
      const saved = activity.agents.get(id);
      showHelper({ id, durationMs: display.durationMs, error: display.error, ...agent, status: activityStatus(display), ...saved });
      for (const source of display.sources ?? []) output.append(sourceLink(el, source));
      return;
    }
    if (worker) return;
    row.dataset.category = display.category ?? fallback;
    row.dataset.repeat = display.mcp ? "mcp" : row.dataset.category;
    row.firstElementChild.firstElementChild.replaceWith(icon(activityIcons[row.dataset.category] ?? "plugin"));
    summary = display.summary;
    if (display.command && !display.summary) label.replaceChildren(toolText("code", display.command, "bash"));
    else label.textContent = display.summary || display.title;
    label.title = label.textContent;
    badge.textContent = display.mcp?.server ?? "";
    badge.title = display.mcp ? display.mcp.server + " / " + display.mcp.tool : "";
    output.replaceChildren();
    function field(title, text, shortened) {
      output.append(el("h3", title), toolText("pre", text, title === "Command" ? "bash" : undefined));
      if (shortened) output.append(el("small", title + " shortened"));
    }
    if (display.command && display.summary) field("Command", display.command, display.commandTruncated);
    if (display.cwd) field("Working directory", display.cwd);
    if (display.mcp) field("Tool", display.mcp.server + " / " + display.mcp.tool);
    for (const input of display.input ?? []) {
      field(input.label || input.name, input.value, input.truncated);
    }
    if (display.inputOmitted) output.append(el("small", display.inputOmitted +
      (display.inputOmitted === 1 ? " more argument hidden" : " more arguments hidden")));
    const state = activityStatus(display);
    const text = display.timedOut ? "Timed out" : state[0].toUpperCase() + state.slice(1);
    set(text, undefined, state === "failed" && !display.timedOut,
      Number.isInteger(display.exitCode) ? "exit " + display.exitCode : !screenshot && display.outcome,
      display.durationMs);
    showStreams(display);
    for (const source of display.sources ?? []) output.append(sourceLink(el, source));
    if (!screenshot && display.error) field("Error", display.error);
    if (display.durationMs != null) output.append(el("small", formatDuration(display.durationMs)));
    if (screenshot) showCapture(content, display.outcome);
    if (!output.childElementCount) output.append(el("small", display.title + " · " + text));
  }
  function showCapture(content, outcome) {
    const note = screenshotInfo(content, outcome);
    if (note) label.replaceChildren("Browser screenshot", el("small", note));
  }
  function documentResult(content) {
    if (!documentTool && name !== "git_pull_request") return;
    let result = content;
    if (typeof result === "string") {
      try { result = JSON.parse(result); } catch { return; }
    }
    if (name === "git_pull_request") {
      const url = result?.compareUrl ?? result?.url;
      if (/^https:\/\//i.test(url) && !output.querySelector(".activity-source")) {
        output.append(sourceLink(el, { title: "Open pull request in browser", url }));
      }
      return;
    }
    if (!result?.artifactId && !result?.draftId) return;
    documentTitle = result.title || documentTitle;
    const change = result.draftId ? undefined : ["updated", "unchanged"].includes(result.action) ? result.action : "created";
    const title = result.draftId ? "Suggested a memory note: " : { updated: "Updated artifact ", unchanged: "Kept artifact ", created: "Created artifact " }[change];
    const documentName = documentTitle || result.draftId || result.artifactId;
    label.textContent = label.title || title + documentName;
    const card = el("div", undefined, "document-card");
    const text = el("div");
    text.append(el("strong", documentName), el("small", result.draftId ? "Suggested memory note" : "Artifact " + change));
    const go = button(result.draftId ? "Review" : "Open", () => workbench.docs.navigate(result.artifactId, result.draftId));
    go.ariaLabel = go.textContent + " " + documentName;
    card.append(icon(result.draftId ? "memory" : "artifacts"), text, go);
    placeDocument(row, result.draftId || result.artifactId, card);
  }
  return { row, describe, bash, set, update, showHelper, showStreams, documentResult, showCapture: screenshot && showCapture };
}

function finishTool(tool, content, changes, display) {
  if (display) tool.update(display, content);
  else {
    tool.describe();
    const { label, detail, output } = toolOutcome(content, tool.bash);
    const streams = tool.bash && output !== undefined;
    tool.set(label, streams ? undefined : content, label === "Failed", tool.showCapture ? undefined : detail);
    if (streams) tool.showStreams(typeof content === "string" ? JSON.parse(content) : content);
    if (tool.showCapture) tool.showCapture(content, detail);
  }
  tool.documentResult(content);
  tool.finished = true;
  if (tool.row.dataset.state === "completed" && !tool.row.querySelector(".wb-artifact")) workbench.artifact(tool.row, changes);
}

function assistantHeading(model, runtime = activeRuntime()) {
  const heading = el("header");
  heading.append(runtimeLogo(runtime), el("span", runtime === "penguin" ? "Code Penguin" : runtimeNames[runtime], "author"));
  if (model) heading.append(el("small", model, "response-model"));
  return heading;
}

function modelIdentity(item, fallback) {
  const raw = item?.responseModel ?? fallback;
  if (!raw) return "";
  return typeof raw === "string" ? raw : displayResponseIdentity(raw);
}

// A command or a started tool is evidence of use. Mentions, availability and
// assistant proposals alone are not. Rebuild the same index on timeline replay.
function pluginOwner({ command, name, args, display }) {
  const plugins = (state.boot?.plugins ?? []).filter(plugin => plugin.kind === "penguin");
  const namespace = value => /^([a-z0-9][a-z0-9-]*):[^:]+$/.exec(value)?.[1];
  if (command) {
    const id = namespace(command.name) ?? namespace(command.skillId);
    if (id) return id;
    return plugins.find(plugin => plugin.commands?.some(alias =>
      alias.name === command.name && alias.skillId === command.skillId))?.id;
  }
  const skill = name === "loadSkill" && args?.id;
  const agent = ["task", "delegate_task"].includes(name) && args?.agent;
  const server = display?.mcp?.server ?? /^mcp__(.+?)__/.exec(name)?.[1];
  if (!skill && !agent && !server) return;
  const matches = plugins.filter(plugin =>
    (skill && plugin.skills?.some(item => item.id === skill)) ||
    (agent && plugin.agents?.some(item => item.name === agent)) ||
    (server && plugin.mcpServers?.some(item => item.name === server)));
  if (matches.length === 1) return matches[0].id;
  if (!matches.length) return namespace(skill || agent);
}

function pluginCapability({ command, name, args, display }) {
  if (command) return "command /" + command.name;
  if (name === "loadSkill") return "skill " + args.id;
  if (args?.agent) return "agent " + args.agent;
  return display?.mcp ? "tool " + display.mcp.server + " / " + display.mcp.tool : "tool " + name;
}

// Finished vendor runs reuse their live rows, which carry no arguments.
const pluginUses = new WeakMap();

// One marker per plugin and turn, at the first use. Further uses raise its count.
function includePlugin(turn, event, anchor, id = pluginOwner(event)) {
  if (!id) return;
  turn.plugins ??= new Map();
  let use = turn.plugins.get(id);
  if (!use) {
    const plugin = state.boot.plugins.find(item => item.kind === "penguin" && item.id === id);
    const label = plugin?.displayName || plugin?.name || id;
    const chip = button("", () => {
      show("plugins");
      if (plugin) viewInstalledPlugin(id);
    }, "command-chip plugin-inclusion");
    chip.dataset.pluginId = id;
    chip.dataset.label = label;
    if (!plugin) chip.dataset.missing = "";
    if (plugin?.iconUrl) prependPluginIcon(chip, plugin.iconUrl, "slash-icon");
    else chip.prepend(icon("plugin"));
    if (event.command) chip.append(el("code", "@" + id));
    const count = el("small", undefined, "inclusion-count");
    chip.append(el("span", "Plugin loaded: " + label + (plugin ? "" : " (not installed)"), "chip-label"), count);
    use = { chip, count, inMessage: anchor.classList.contains("user"), capabilities: new Set(), calls: new Set() };
    turn.plugins.set(id, use);
    if (use.inMessage) anchor.prepend(chip);
    else placeInclusion(turn, chip, anchor);
  }
  use.calls.add(event.command ? "command" : event.id ?? event);
  use.capabilities.add(pluginCapability(event));
  use.chip.dataset.capabilities = use.chip.title = [...use.capabilities].join(" · ");
  use.count.textContent = use.calls.size > 1 ? "×" + use.calls.size : "";
}

function placeInclusion(turn, chip, anchor) {
  let row = turn.pluginList ?? anchor.nextElementSibling;
  if (!row?.classList.contains("plugin-inclusions")) {
    row = el("div", undefined, "plugin-inclusions");
    anchor.after(row);
  }
  row.append(chip);
  const chips = [...turn.plugins.values()].filter(use => !use.inMessage).map(use => use.chip);
  if (!turn.pluginList && chips.length >= 4) {
    // Four or more would outgrow the answer. Share one line at the first use.
    const list = turn.pluginList = el("details", undefined, "plugin-inclusions");
    list.open = transcriptDetail === "Verbose";
    const summary = el("summary");
    summary.append(icon("plugin"), el("span"), icon("right"));
    list.append(summary);
    const rows = new Set(chips.map(item => item.parentElement));
    rows.values().next().value.before(list);
    list.append(...chips);
    for (const old of rows) old.remove();
  }
  if (turn.pluginList) turn.pluginList.querySelector("summary span").textContent = chips.length + " plugins loaded";
}

// Attached skills travel as text behind the message. See the send path in runChat.
function splitAttachedSkills(content) {
  const [text, ...parts] = (content ?? "").split(/\n\n\[Skill: ([a-z0-9][a-z0-9:-]*)\]\n/);
  return { text, skills: parts.flatMap((id, index) => index % 2 ? [] : [{ id, instructions: parts[index + 1] }]) };
}

function appendUser(turns, item, session, activity, previous) {
  if (item.background) {
    const { label, results } = backgroundDelivery(item.background, activity.agents);
    const details = el("details", undefined, "helper-delivery");
    details.dataset.collapseKey = JSON.stringify(item.background.taskIds);
    details.append(el("summary", label));
    for (const { name, status, text } of results) {
      const row = el("div");
      row.append(el("strong", name), " · " + status);
      if (text) row.append(el("p", text));
      details.append(row);
    }
    turns.user(item, details);
    return label;
  }
  const node = messageNode(item, session, { previous });
  turns.user(item, node);
  if (!node) return;
  const turn = turns.resolve();
  if (item.command) {
    const owner = pluginOwner(item);
    if (owner) includePlugin(turn, item, node, owner);
    else node.prepend(commandChip(item.command));
  }
  for (const { id } of splitAttachedSkills(item.content).skills) {
    includePlugin(turn, { id: "attached " + id, name: "loadSkill", args: { id } }, node);
  }
}

function commandChip(command) {
  const chip = el("span", undefined, "command-chip");
  const name = typeof command.name === "string" ? command.name : "";
  if (name) chip.append(el("code", `/${name}`));
  const known = state.commands.find(({ name: candidate }) => candidate === name);
  if (known?.label) chip.append(el("span", known.label, "chip-label"));
  return chip;
}

function reasoningBlock(text, { interrupted = false, streaming = false } = {}) {
  const details = el("details", undefined, "reasoning");
  details.open = transcriptDetail !== "Normal";
  details.dataset.state = interrupted ? "interrupted" : streaming ? "streaming" : "completed";
  const summary = el("summary");
  summary.append(icon("reason"), el("span", interrupted ? "Reasoning (interrupted)" : "Reasoning"), icon("right"));
  const body = markdown(text);
  body.classList.add("reasoning-body");
  if (interrupted) body.classList.add("reasoning-partial");
  details.append(summary, body);
  return details;
}

function copyIcon(source, label) {
  const control = button(undefined, async () => {
    try {
      if (window.penguinDesktop) await window.penguinDesktop.copyCode(source());
      else await navigator.clipboard.writeText(source());
      control.replaceChildren(icon("check"));
      control.classList.add("done");
      setTimeout(() => {
        control.replaceChildren(icon("copy"));
        control.classList.remove("done");
      }, 1200);
    } catch { notice("Select the text to copy it manually."); }
  }, "msg-action");
  control.title = label;
  control.setAttribute("aria-label", label);
  control.append(icon("copy"));
  return control;
}

const actionDefs = {
  edit: { icon: "edit", title: "Edit this message" },
  quote: { icon: "quote", title: "Quote in reply" },
  revert: { icon: "revert", title: "Revert from this message" },
  fork: { icon: "fork", title: "Start new session with this message" },
  regenerate: { icon: "regenerate", title: "Regenerate this response" },
};

function actionButton(action, sessionId, item) {
  if (action === "copy") return copyIcon(() => item.content, "Copy message");
  const def = actionDefs[action];
  if (!def) return el("span");
  const control = el("button", undefined, "msg-action");
  control.type = "button";
  control.title = action === "fork" ? "Fork chat from this message" : def.title;
  control.setAttribute("aria-label", def.title);
  control.dataset.messageAction = action;
  if (action !== "quote") {
    control.dataset.branchAction = "";
    control.disabled = state.busy;
    describeDisabled(control, "Wait for the current operation to finish.");
  }
  control.append(icon(def.icon));
  if (action === "quote") {
    control.onclick = () => {
      const input = $("prompt");
      const quote = item.content.replace(/^/gm, "> ") + "\n\n";
      if (quote.length + input.value.length > input.maxLength) return notice("This quote would exceed the message limit.", "warning");
      input.setRangeText(quote, 0, 0, "end");
      input.dispatchEvent(new Event("input"));
      focusComposer();
    };
  } else if (action === "revert") {
    control.onclick = () => revertMessage(sessionId, item.eventIndex);
  } else if (action === "edit") {
    control.onclick = () => editMessage(sessionId, item.eventIndex, item.content);
  } else if (action === "regenerate") {
    control.onclick = () => runChat("", true, item.eventIndex);
  } else if (action === "fork") {
    control.onclick = () => threads.manage(sessionId, "fork", item.eventIndex);
  }
  return control;
}

const responseNode = (eventIndex) => $("messages").querySelector(`[data-event-index="${eventIndex}"]`);
const followingChat = (scroll) => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 32;

const turnRail = mountTurnRail({ el, chat: $("chat"), scroll: $("scroll"), inner: $("scroll").querySelector(".chat-inner") });
function setEmpty(empty) {
  $("empty").hidden = !empty;
  $("chat").classList.toggle("is-empty", empty);
}
function syncJump() {
  $("jump-latest").hidden = followingChat($("scroll")) || !$("empty").hidden;
}
$("scroll").addEventListener("scroll", syncJump, { passive: true });
const chatSize = new ResizeObserver(() => {
  syncJump();
  turnRail.layout();
});
chatSize.observe($("scroll"));
chatSize.observe($("scroll").querySelector(".chat-inner"));
$("jump-latest").onclick = () => {
  $("scroll").scrollTop = $("scroll").scrollHeight;
  syncJump();
  focusComposer({ preventScroll: true });
};

let variantUndo;
function compareVariants(sessionId, item) {
  if (state.busy || state.operation || sessionId !== state.session?.id) return;
  const { eventIndex, variants: { selected, count } } = item;
  const events = state.session.events;
  const alternatives = responseVariants(events).get(eventIndex)?.alternatives;
  if (!alternatives || alternatives.size + 1 !== count) return notice("Reopen the chat to refresh the response list.", "warning");
  const texts = [events[eventIndex].content ?? "", ...[...alternatives.values()].map(group => group.at(-1).event.content ?? "")];
  const choices = texts.map((_, i) => [String(i + 1), "A" + (i + 1) + (i + 1 === selected ? " · current" : "")]);
  const from = field("Compare from", "from", String(selected), { choices });
  const to = field("Compare to", "to", String(selected === 1 ? 2 : selected - 1), { choices });
  const controls = el("div", undefined, "fields");
  controls.append(from, to);
  const diff = el("pre", undefined, "variant-diff");
  diff.id = "variant-diff";
  diff.tabIndex = 0;
  diff.ariaLabel = "Response text differences";
  const summary = el("small", "", "muted");
  summary.setAttribute("role", "status");
  function refresh() {
    const a = Number(from.querySelector("select").value);
    const b = Number(to.querySelector("select").value);
    const lines = responseDiff(texts[a - 1], texts[b - 1]);
    const added = lines.filter(([sign]) => sign === "+").length;
    const removed = lines.filter(([sign]) => sign === "-").length;
    summary.textContent = lines.length ? `A${a} → A${b} · ${added} lines added · ${removed} removed` : "Identical response text";
    diff.replaceChildren();
    // Batch consecutive lines so a large pasted response stays cheap to display.
    for (let i = 0; i < lines.length;) {
      const sign = lines[i][0];
      const group = [];
      while (i < lines.length && lines[i][0] === sign) group.push(sign + " " + lines[i++][1]);
      diff.append(el("span", group.join("\n"), sign === "+" ? "added" : sign === "-" ? "removed" : ""));
    }
    $("confirm").textContent = "Keep A" + b;
  }
  controls.onchange = refresh;
  modal("Compare responses", "Keep", async form => {
    const variant = Number(form.get("to"));
    if (variant === selected) return;
    if (state.session?.events !== events || state.operation || state.busy) throw new Error("Chat changed. Reopen the comparison.");
    await showVariant(sessionId, eventIndex, variant, Math.sign(variant - selected), selected);
  }, [controls, summary, diff], "Keep selects the second response for this chat. Workspace files stay unchanged.");
  refresh();
}

function responseNavigation(sessionId, item) {
  const { selected, count } = item.variants;
  const nav = el("div", undefined, "response-variants");
  nav.setAttribute("role", "group");
  nav.setAttribute("aria-label", "Response variants");
  const arrow = (step, glyph, label) => {
    const target = selected + step;
    const control = button("", () => showVariant(sessionId, item.eventIndex, target, step), "msg-action");
    control.setAttribute("aria-label", label);
    control.title = label;
    control.append(icon(glyph));
    control.dataset.variantStep = step;
    control.toggleAttribute("data-variant-boundary", target < 1 || target > count);
    control.disabled = state.busy || target < 1 || target > count;
    return control;
  };
  const indicator = el("span", `A${selected} / ${count}`);
  indicator.setAttribute("role", "img");
  indicator.setAttribute("aria-label", `Response ${selected} of ${count}`);
  nav.append(arrow(-1, "left", "Previous response"), indicator, arrow(1, "right", "Next response"));
  const compare = button("Compare", () => compareVariants(sessionId, item), "msg-action variant-action");
  compare.ariaLabel = `Compare response A${selected} with other variants`;
  compare.dataset.variantCompare = "";
  compare.dataset.branchAction = "";
  compare.disabled = state.busy;
  nav.append(compare);
  if (variantUndo?.sessionId === sessionId && variantUndo.eventIndex === item.eventIndex && variantUndo.variant === selected) {
    const original = variantUndo.original;
    const undo = button("Undo", () => showVariant(sessionId, item.eventIndex, original, Math.sign(original - selected)), "msg-action variant-action");
    undo.title = "Return to A" + original;
    undo.ariaLabel = `Undo selection of A${selected} and return to A${original}`;
    undo.dataset.variantUndo = "";
    undo.dataset.branchAction = "";
    undo.disabled = state.busy;
    nav.append(undo);
  }
  return nav;
}

async function showVariant(sessionId, eventIndex, variant, step, original) {
  if (state.busy || state.session?.id !== sessionId) return;
  state.busy = true;
  state.tracking++;
  syncControls();
  try {
    const session = await request(`/api/sessions/${sessionId}/variants`, "PATCH", { eventIndex, variant });
    variantUndo = original ? { sessionId, eventIndex, variant, original } : null;
    state.session = session;
    renderMessages(eventIndex);
    const selected = responseNode(eventIndex)?.querySelector(".response-variants span");
    if (selected && state.view === "chat") $("action-announcement").textContent = selected.ariaLabel;
    renderModel();
    renderBranchOrigin();
    if (original) $("dialog").addEventListener("close", () => responseNode(eventIndex)?.querySelector("[data-variant-undo]")?.focus({ preventScroll: true }), { once: true });
  } catch (error) {
    if (original) throw error;
    notice(error.message);
  } finally {
    state.busy = false;
    syncControls();
    const node = responseNode(eventIndex);
    const control = node?.querySelector(`[data-variant-step="${step}"]:enabled`) ??
      node?.querySelector("[data-variant-step]:enabled") ?? node;
    control?.focus({ preventScroll: true });
  }
}

function reasoningState(details) {
  return details && {
    open: details.open, visible: details.open && details.closest(".tool-group")?.open, top: details.lastElementChild.scrollTop,
    focused: details.firstElementChild === document.activeElement,
  };
}

function restoreReasoning(details, state) {
  if (details && state) {
    details.open = state.open;
    const group = details.closest(".tool-group");
    if (state.visible && group) group.open = true;
    details.lastElementChild.scrollTop = state.top;
    if (state.focused) details.firstElementChild.focus({ preventScroll: true });
  }
}

// Reasoning joins the activity above its response, so steps that only think and
// call tools share one disclosure. Returns that activity, if the response has reasoning.
function placeResponse(block, node, pending) {
  const details = node?.querySelector(":scope > .reasoning");
  let group;
  if (details) {
    if (node.dataset.reasoningKey) details.dataset.responseKey = node.dataset.reasoningKey;
    if (pending?.details?.isConnected) {
      pending.details.replaceWith(details);
      group = details.closest(".tool-group");
    } else appendReasoning(group = openActivity(block, el, icon, pending?.node), details);
  } else pending?.details?.remove();
  const visible = node?.childElementCount;
  if (pending) {
    if (visible) pending.node.replaceWith(node);
    else pending.node.remove();
  } else if (visible) block.append(node);
  return group;
}

function turnNotice(state, message) {
  const node = el("p", undefined, "turn-notice");
  node.dataset.state = state;
  node.append(icon("warning"), message);
  return node;
}

function recoveryNotice(status, message, error) {
  const node = turnNotice(status, message);
  const sessionId = state.session?.id;
  function action(label, callback) {
    const control = button(label, () => {
      if (!state.busy && state.session?.id === sessionId) callback();
    }, "quiet-button");
    control.dataset.branchAction = "";
    control.disabled = state.busy;
    node.append(control);
  }
  if (status === "failed" && runtimeInfo()?.features.regenerate) {
    action("Retry", () => void runChat("", true));
  } else {
    action("Continue", () => runCommand("/continue"));
  }
  if (runtimeInfo()?.features.commands) action("Compact", () => runCommand("/compact"));
  if (activeRuntime() === "penguin") action("Fork", () => threads.manage(sessionId, "fork"));
  if (status !== "cancelled") node.append(copyButton(error || message, "Copy error"));
  return node;
}

function storageNotice(item) {
  const limited = [item.content, item.reasoning].some((value) =>
    /\[(?:(?:response|reasoning|tool output) truncated to fit the session event limit|reasoning omitted: session size limit)\]$/.test(value));
  return limited ? turnNotice("truncated", "The saved copy is incomplete because it reached the session size limit.") : null;
}

// Vendor transcripts store one text summary per run. Keep the richer rows
// already on screen when that same saved event is rendered after a run.
function activityKey(item) {
  return JSON.stringify([item.id, item.timestamp]);
}

function runtimeActivity(item, activity) {
  const tool = toolActivity({ id: item.id, name: runtimeNames[item.runtime ?? activeRuntime()] + " activity" }, activity);
  if (!item.display) tool.row.dataset.recorded = "";
  if (item.display) tool.update(item.display, item.content);
  else tool.set(item.runtimeInterrupted ? "Interrupted" : "Recorded", item.content);
  const warning = storageNotice(item);
  if (warning) tool.row.firstElementChild.append(warning);
  return tool.row;
}

function appendSavedActivities(item, block, turn, activity) {
  // Saved runtime output has no per-output IDs or unambiguous delimiters.
  // Share one log across the rows, without guessing which lines belong to whom.
  const log = el("details", undefined, "tool-log");
  const pre = ansiOutput(item.content ?? "", el);
  log.append(el("summary", "Saved run output"), codeWindow(pre.textContent, "log", false, pre));
  let group;
  const helpers = new Set();
  for (const { id, display } of item.activities) {
    if (display.subagent) {
      const helperId = display.subagent.id || id;
      if (helpers.has(helperId)) continue;
      helpers.add(helperId);
    }
    const tool = toolActivity({ id, display }, activity);
    tool.update(display);
    if (activityStatus(display) === "running") tool.set("Interrupted");
    if (item.content) {
      const output = tool.row.querySelector(".tool-output");
      if (item.activities.length === 1) output.append(log.lastElementChild);
      else output.append(button("View saved run output", () => {
        log.open = true;
        log.firstElementChild.focus();
      }, "quiet-button"));
    }
    group = appendActivity(block, tool.row, el, icon);
    includePlugin(turn, { id, display }, group);
  }
  if (item.content && item.activities.length > 1) group.append(log);
  const warning = storageNotice(item);
  if (warning) block.append(warning);
  return group;
}

// Cache only the rendered message body. Surrounding controls, permissions,
// attachment links and activity groups are derived from the latest session.
const messageBodies = new WeakMap();
// `final` marks the answer that ends a run. Only that one gets a footer: text
// followed by tool calls, and text of a run that still works, stays plain.
function messageNode(item, session = state.session, { completed = false, final = false, previous } = {}) {
  const isAssistant = item.role === "assistant";
  // Some models send only line breaks before a tool call.
  const hasBody = Boolean(isAssistant ? item.content?.trim() : item.content);
  if (!hasBody && !isAssistant && !item.command && !item.attachments?.length) return null;
  // Penguin's own loop ends a run on such a reply. Other agents may finish with activity only.
  const unanswered = isAssistant && !hasBody && !item.toolCalls?.length && !item.runtimeInterrupted &&
    (item.runtime ?? activeRuntime()) === "penguin";
  if (isAssistant && !hasBody && !item.reasoning && !item.variants && !unanswered) return null;
  const isHandoff = session?.branchType === "fork" && item.eventIndex === 0 && item.role === "user"
    && item.content?.startsWith("Conversation hand-off from ");
  const item0 = el("article", undefined, isAssistant ? "assistant-response" : isHandoff ? "message handoff" : "message user");
  if (isHandoff) {
    const details = el("details");
    details.append(el("summary", "Conversation hand-off"), markdown(item.content));
    item0.append(details);
  } else {
    if (item.guidance?.id) {
      item0.dataset.guidanceId = item.guidance.id;
      item0.append(el("small", "Guidance delivered", "guidance-delivered"));
    }
    if (session?.events?.[item.eventIndex]?.injected) item0.append(el("small", "Manually added", "muted"));
    if (item.attachments?.length) {
      const list = el("ul", undefined, "attachment-list");
      list.setAttribute("aria-label", "Message attachments");
      list.append(...item.attachments.map((file) => attachmentItem(file, { session: item.sessionId ?? session?.id })));
      item0.append(list);
    }
    if (isAssistant && item.reasoning) item0.append(reasoningBlock(item.reasoning, { interrupted: item.runtimeInterrupted }));
    if (hasBody) {
      const { text, skills } = isAssistant ? { text: item.content, skills: [] } : splitAttachedSkills(item.content);
      const key = Number.isInteger(item.eventIndex)
        ? [session?.id, item.eventIndex, item.role, item.variants?.selected ?? 1].join(":") : null;
      const cached = previous?.get(item.eventIndex);
      if (key && cached?.key === key && cached.text === text) {
        item0.append(...cached.nodes);
        messageBodies.set(item0, cached);
      } else {
        const first = item0.childElementCount;
        renderChatContent(item0, text, isAssistant, false, key);
        if (key) messageBodies.set(item0, { key, text, nodes: [...item0.children].slice(first) });
      }
      for (const skill of skills) {
        const details = el("details", undefined, "attached-skill");
        const summary = el("summary");
        summary.append(icon("skills"), el("span", "Skill attached · " + skill.id));
        details.append(summary, el("pre", skill.instructions, "skill-instructions"));
        item0.append(details);
      }
    }
  }
  if (unanswered) item0.append(turnNotice("empty", "The model sent no answer and no tool call. Try again or choose another model."));
  if (isAssistant && item.runtimeInterrupted) item0.append(turnNotice("interrupted", "Interrupted response · Partial output"));
  const warning = storageNotice(item);
  if (warning) item0.append(warning);
  if (Number.isInteger(item.eventIndex)) {
    item0.dataset.eventIndex = item.eventIndex;
    item0.dataset.reasoningKey = `${item.id ?? item.eventIndex}:${item.variants?.selected ?? 1}`;
    item0.tabIndex = -1;
    const actions = el("footer", undefined, "message-actions");
    const sessionId = session?.id;
    const cards = [...item0.querySelectorAll(":scope > .markdown-card")];
    for (const action of item.actions ?? []) {
      if (action === "regenerate" || action === "fork") continue;
      if (action === "copy" && (isAssistant || item0.querySelector(":scope > .standalone-code"))) continue;
      actions.append(actionButton(action, sessionId, item));
    }
    if (item.variants?.count > 1) actions.append(responseNavigation(sessionId, item));
    if (hasBody) {
      actions.append(actionButton("quote", sessionId, item));
      // Panel controls copy a fragment. The footer always copies the original response.
      if (isAssistant) actions.append(actionButton("copy", sessionId, item));
    }
    if (item.role === "user" && item.actions?.includes("edit")) actions.append(actionButton("revert", sessionId, item));
    if (!item.toolCalls?.length) {
      for (const action of ["regenerate", "fork"]) {
        if (!item.actions?.includes(action) || (action === "regenerate" && !runtimeInfo().features.regenerate)) continue;
        const control = actionButton(action, sessionId, item);
        if (completed) {
          actions.classList.add("run-actions");
          control.dataset.runAction = action;
        }
        actions.append(control);
      }
    }
    if (isAssistant && cards.length && item.id && sessionId && !item.runtimeInterrupted) {
      actions.append(workbench.docs.saveMenu(sessionId, item.id));
    }
    if (actions.children.length && (!isAssistant || final)) item0.append(actions);
  }
  return item0;
}

function transcript(events = []) {
  return events.filter((event) => ["assistant", "user", "tool"].includes(event.role));
}

function timelineFallback(events = []) {
  const items = [];
  let hasUser = false;
  for (const [eventIndex, event] of events.entries()) {
    if (event.reverted || !["user", "assistant", "tool"].includes(event.role)) continue;
    const actions = [];
    if (event.content) actions.push("copy");
    if (event.role === "user") { actions.push("edit"); hasUser = true; }
    actions.push("fork");
    if (event.role === "assistant" && hasUser) actions.push("regenerate");
    items.push({ ...event, eventIndex, actions, toolCalls: event.toolCalls ?? event.tool_calls,
      toolCallId: event.toolCallId ?? event.tool_call_id });
  }
  return items;
}

function savedModels(events = []) {
  const models = new Map();
  let last;
  for (const [index, event] of events.entries()) {
    if (event.responseVariant || event.variantSelection) continue;
    if (event.role === "user") last = undefined;
    if (event.role === "assistant") {
      last = index;
      if (event.responseModel) {
        models.set(index, typeof event.responseModel === "string" ? event.responseModel : displayResponseIdentity(event.responseModel));
      }
    }
    if (event.runUsageDetails || event.runUsage) {
      if (last !== undefined && !models.has(last)) {
        const identity = displayResponseIdentity(latestModel([event]) ?? {});
        if (identity) models.set(last, identity);
      }
      last = undefined;
    }
  }
  return models;
}

// Streams own their DOM, timers and interaction queues. Switching conversations
// mounts an existing live view, or builds a fresh view from saved history.
const runs = new Map();
const outcomes = new Map();
const autoDrafts = new Map();
const guidanceCards = new Map();
const runFor = id => id && [...runs.values()].find(run => run.sessionId === id);
state.runFor = runFor;
const navigationLocked = () => state.operation || state.picking || (state.busy && !currentView.running);
// Configuration changes apply to the next run, so only exclusive operations lock settings.
const settingsBusy = () => state.operation;

function chatView(messages, status, timing, approval) {
  const view = { messages, status, timing, approval, activity: conversationActivity(), approvals: new Map(), steer: false };
  view.turns = conversationTurns(messages, el, assistantHeading);
  view.guidance = guidanceQueue({ $, el, button, state, request, syncDraft, cards: guidanceCards,
    snapshotPrompt, restorePrompt, contextFiles, discardUnusedPastes,
    notice: (text, severity) => {
      if (!severity) runNotice(view, text);
      else if (view === currentView) notice(text, severity);
    },
    announce: text => {
      if (view === currentView && state.view === "chat") $("action-announcement").textContent = text;
    } });
  return view;
}
let currentView = chatView($("messages"), $("run-status"), $("run-timing"), $("approval"));
let { turns, guidance } = currentView;

// Server guidance belongs to a run. Local follow-ups share a queue across
// view teardown, with the same cancellation and attachment lifecycle.
const followUps = guidanceQueue({ $, el, button, state, request, syncDraft, cards: guidanceCards,
  snapshotPrompt, restorePrompt, contextFiles, discardUnusedPastes, notice,
  announce: message => { $("action-announcement").textContent = message; } });

function queuedFor(session) {
  return [...guidanceCards.values()].filter(card => card.afterRun && card.session === session && card.status === "queued")
    .sort((left, right) => (left.order ?? Infinity) - (right.order ?? Infinity));
}

let draggedCard;
function reorderQueue(card, other, after) {
  const queue = queuedFor(card.session).filter(item => item !== card);
  queue.splice(queue.indexOf(other) + (after ? 1 : 0), 0, card);
  queue.forEach((item, index) => { item.order = index; });
  if (after) other.node.after(card.node);
  else other.node.before(card.node);
  refreshQueueRail();
}

function queueControls(card) {
  const controls = el("span", undefined, "queue-controls");
  function move(delta, control, opposite) {
    const queue = queuedFor(card.session);
    const other = queue[queue.indexOf(card) + delta];
    if (!other) return;
    reorderQueue(card, other, delta > 0);
    // Moving the card drops focus, and the end of the queue disables a button.
    (control.disabled ? opposite : control).focus();
    $("action-announcement").textContent = "Moved to " + (queue.indexOf(card) + delta + 1) + " of " + queue.length;
  }
  const grip = el("span", "⠿", "queue-grip");
  grip.ariaHidden = "true";
  grip.title = "Drag to reorder";
  grip.draggable = true;
  grip.ondragstart = event => {
    draggedCard = card;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", card.text);
    event.dataTransfer.setDragImage(card.node, 0, 0);
  };
  grip.ondragend = () => { draggedCard = undefined; };
  card.node.ondragover = event => {
    if (!draggedCard || draggedCard.session !== card.session || draggedCard.status !== "queued") return;
    event.preventDefault();
    if (draggedCard === card) return;
    const { top, height } = card.node.getBoundingClientRect();
    const queue = queuedFor(card.session);
    const after = event.clientY > top + height / 2;
    if (queue.indexOf(draggedCard) - queue.indexOf(card) !== (after ? 1 : -1)) reorderQueue(draggedCard, card, after);
  };
  card.node.ondrop = event => { if (draggedCard) event.preventDefault(); };
  const edit = button("Edit", () => {
    if (state.picking || codeComposer.open) return notice("Finish inserting code or context first.", "warning");
    const draft = snapshotPrompt();
    if (draft.text || draft.context.length) {
      stashPrompt(draft);
      notice("Draft stashed · Open History to restore it.", "info");
    }
    followUps.commitFollowUp(card.id);
    restorePrompt(card.draft);
  });
  const up = button("↑", () => move(-1, up, down));
  up.ariaLabel = "Move up";
  const down = button("↓", () => move(1, down, up));
  down.ariaLabel = "Move down";
  const send = button("Send now", () => runFollowUp(currentView, card));
  controls.append(grip, edit, up, down, send);
  card.action.before(controls);
  return card.queue = { controls, up, down, send };
}

function refreshQueueRail() {
  const rail = $("queue-rail");
  const items = queuedFor(state.session?.id);
  rail.hidden = !items.length;
  rail.textContent = items.length + "/5 queued" + (state.run ? " after run" : " · Send when ready");
  for (const [index, card] of items.entries()) {
    card.order = index;
    const { up, down, send } = card.queue?.controls.isConnected ? card.queue : queueControls(card);
    up.disabled = index === 0;
    down.disabled = index === items.length - 1;
    send.disabled = Boolean(state.busy || state.operation || state.picking || card.starting);
    send.title = state.busy ? "Wait for the running turn to finish" : "Send this follow-up";
  }
}
$("queue-rail").onclick = () => {
  const collapsed = $("guidance").classList.toggle("queue-collapsed");
  $("queue-rail").setAttribute("aria-expanded", String(!collapsed));
};
new MutationObserver(refreshQueueRail).observe($("guidance"), { childList: true, subtree: true, attributes: true, attributeFilter: ["data-status"] });

// Announce milestones only. Timers, token deltas and background conversations
// must never turn the transcript into a stream of screen-reader announcements.
let announcementTimer;
let lastAnnouncement = -Infinity;
function announceResponse(view, message, approval = false) {
  if (view !== currentView || state.view !== "chat") return;
  clearTimeout(announcementTimer);
  const publish = () => {
    if (view !== currentView || state.view !== "chat") return;
    if (approval && !view.pendingApprovals) return;
    $("response-announcement").textContent = message;
    lastAnnouncement = performance.now();
  };
  const delay = lastAnnouncement + 1000 - performance.now();
  if (delay > 0) announcementTimer = setTimeout(publish, delay);
  else publish();
}

function runNotice(view, text) {
  view.error = text;
  if (view === currentView) notice(text);
}

function newConversationView() {
  const { messages, status, timing, approval } = currentView;
  return chatView(messages.cloneNode(false), status.cloneNode(false), timing.cloneNode(false), approval.cloneNode(false));
}

function restoreTerminalState(view, session) {
  const last = session?.events?.slice(segmentStart()).findLast(event => event.runtimeState);
  if (last?.stopReason === "paused") view.paused = { turns: last.turns, skippedToolCalls: 0 };
  view.loopGuard = last?.stopReason === "loop-guard";
  if (last?.stopReason === "max-turns" || last?.stopReason === "truncated") view.limit = resultLimit(last, activeRuntime());
}

function mountConversation(session) {
  const live = runFor(session?.id);
  const old = currentView;
  const focusedAction = old.messages.querySelector(".send-failure button:focus");
  if (old.sessionId) {
    const auto = $("run-auto").value;
    if (auto) autoDrafts.set(old.sessionId, auto);
    else autoDrafts.delete(old.sessionId);
  }
  $("run-auto").value = autoDrafts.get(session?.id) ?? "";
  const view = live ?? newConversationView();
  if (old !== view) {
    clearRecall();
    clearTimeout(announcementTimer);
    $("response-announcement").textContent = "";
    $("action-announcement").textContent = "";
    if (!old.messages.contains(old.approval)) old.approval.remove();
    chatFind.close();
    old.messages.replaceWith(view.messages);
    old.status.replaceWith(view.status);
    old.timing.replaceWith(view.timing);
    if (!view.messages.contains(view.approval)) $("guidance").before(view.approval);
    if (view.approval.childElementCount > 0) workbench?.exitBrowserFullscreen();
    $("alert").hidden = true;
    currentView = view;
    ({ turns, guidance } = view);
  }
  view.sessionId = session?.id;
  if (live?.options?.provider) {
    $("provider").value = live.options.provider;
    choices($("model"), modelOptions(live.options.provider), live.options.model);
  }
  if (old.running || live) state.busy = Boolean(live);
  state.run = live?.id;
  state.steer = Boolean(live?.steer);
  state.liveModel = live?.liveModel ?? null;
  $("stop").disabled = Boolean(live?.stopping);
  if (!live || live.restored) {
    delete view.status.dataset.state;
    view.timing.title = "";
    const outcome = !live && outcomes.get(session?.id);
    if (!live && !outcome) restoreTerminalState(view, session);
    if (outcome) {
      view.limit = outcome.limit;
      view.paused = outcome.paused;
      view.loopGuard = outcome.loopGuard;
      view.error = outcome.error;
    }
    renderMessages();
    if (outcome) {
      view.status.textContent = outcome.status;
      view.info = outcome.info;
      view.timing.textContent = outcome.timing;
    }
  }
  if (live?.restored) restoredStatus(live);
  if (old !== view && live) {
    if (view.pendingApprovals) announceResponse(view, view.status.textContent, true);
    else announceResponse(view, "Response in progress");
  }
  if (view.error) notice(view.error);
  setEmpty(!live && !view.messages.children.length);
  renderRunNote();
  renderHelperStrip(helpersOf(view));
  turnRail.sync();
  if (focusedAction?.isConnected) focusedAction.focus({ preventScroll: true });
  syncJump();
}

// Provider retries count down to the server's own retry time. `show` mirrors the
// text in the conversation; without arguments it restores the default label.
function startRetry(view, { retry, retries, delayMs, nextRetryAt, backoff = false }, show = () => {}) {
  clearRetry(view);
  const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : undefined;
  // A replayed event may be in the past. Never wait longer than the server does.
  const wait = Number.isFinite(nextRetryAt)
    ? Math.min(Math.max(0, nextRetryAt - Date.now() - clockOffset), delay ?? Infinity) : delay ?? 0;
  const until = Date.now() + wait;
  const label = "Retry " + (retry ?? 1) + (retries > 0 ? "/" + retries : "");
  const countdown = view.retry = { text: "", timer: undefined, backoff, show };
  function tick() {
    const left = until - Date.now();
    const seconds = Math.max(0, Math.ceil(left / 1000));
    countdown.text = label + (seconds ? " in " + seconds + " s" : " now");
    view.status.textContent = countdown.text;
    view.status.dataset.state = "retry";
    show(countdown.text);
    if (seconds) countdown.timer = setTimeout(tick, Math.max(20, left - (seconds - 1) * 1000));
  }
  tick();
}

function clearRetry(view) {
  const { retry } = view;
  if (!retry) return;
  clearTimeout(retry.timer);
  view.retry = null;
  view.status.textContent = "Waiting for the model…";
  view.status.dataset.state = "active";
  retry.show();
  if (retry.backoff) {
    view.recoveryNote = "";
    if (view === currentView) renderRunNote();
  }
}

// Helper output and queued guidance arrive while the provider wait goes on.
const keepsRetry = new Set(["agent_delta", "agent_event", "agent_status", "guidance", "ping"]);

// ---- Working subagents ------------------------------------------------------
// A live chat knows them from its own stream. A reattached one gets the same
// states from the run list every two seconds.
const serverNow = () => Date.now() + clockOffset;
const backgroundWait = "Waiting for background tasks";
const liveHelpers = run => (run.subagents ?? []).map(({ status, ...agent }) => ({ ...agent, state: status, status: "running" }));
const helpersOf = view => !view.running || view.finished ? []
  : view.restored ? view.helpers ?? [] : [...view.activity.agents.values()].filter(agent => agent.status === "running");

/** The run status names the working subagents for as long as there are any, never the call that started them. */
function showHelperStatus(view) {
  const helpers = helpersOf(view);
  const leadWaits = [...view.approvals.values()].some(entry => !entry.helper);
  if ((helpers.length || view.waitingBackground) && !view.stopping && !view.retry && !leadWaits) {
    const text = view.waitingBackground && !helpers.some(agent => agent.state === "waiting_approval")
      ? backgroundWait : helperStatus(helpers, serverNow());
    if (view.status.textContent !== text) view.status.textContent = text;
  }
  if (view === currentView) renderHelperStrip(helpers);
}

const followHelpers = (view, handle) => event => {
  if (event.type === "background" || event.type === "started" || event.type === "message" && event.data.role === "user") {
    view.waitingBackground = event.type === "background" && event.data.action === "waiting";
    if (!view.waitingBackground && view.status.textContent === backgroundWait) view.status.textContent = "Waiting for the model…";
  }
  handle(event);
  showHelperStatus(view);
};

// Rows are updated in place, so a click or the focus never lands on a replaced button.
function renderHelperStrip(helpers) {
  // Registry-only runs have no live transcript to host the stop controls.
  const strip = $("subagent-strip");
  if (!currentView.restored) helpers = [];
  const rows = new Map([...strip.children].map(row => [row.dataset.id, row]));
  for (const agent of helpers) {
    let row = rows.get(agent.id);
    rows.delete(agent.id);
    if (!row) {
      row = el("div", undefined, "subagent-row");
      row.dataset.id = agent.id;
      const open = button("", () => workbench.activity.openAgent(agent.id), "quiet-button subagent-open");
      open.title = "Open subagent chat";
      open.disabled = Boolean(currentView.restored);
      open.append(icon("reason"), el("strong", agent.name), el("span"));
      const stop = button("", () => void stopHelper(agent.id), "subagent-stop");
      stop.ariaLabel = stop.title = "Stop subagent " + agent.name;
      row.append(open, stop);
      strip.append(row);
    }
    const label = [helperState(agent), helperActivity(agent, serverNow())].filter(Boolean).join(" · ");
    const status = row.querySelector("span");
    if (status.textContent !== label) status.textContent = label;
    row.dataset.state = agent.state ?? "running";
    const stop = row.lastElementChild;
    // A runtime's own inner subagents end only with the run.
    stop.hidden = !agent.canStop;
    stop.disabled = agent.state === "stopping";
  }
  for (const row of rows.values()) {
    if (row.contains(document.activeElement)) focusComposer();
    row.remove();
  }
  strip.hidden = !helpers.length;
}

async function stopHelper(subagentId) {
  const view = currentView;
  const agent = helpersOf(view).find(({ id }) => id === subagentId);
  if (!agent || agent.state === "stopping") return;
  const before = agent.state;
  agent.state = "stopping";
  view.updateHelper?.(agent);
  showHelperStatus(view);
  workbench.activity.tick();
  try { await request("/api/subagent/stop", "POST", { id: view.id, subagentId }); }
  catch (error) {
    // Finished in the meantime: its result is already on the way.
    if (["subagent_ended", "run_ended"].includes(error.code)) return;
    agent.state = before;
    view.updateHelper?.(agent);
    showHelperStatus(view);
    notice(error.message);
  }
}

// A request retry reports the attempt that failed, out of all attempts. A run
// recovery already counts its own retries.
const requestRetry = data => ({ retry: data.attempt, retries: data.maxAttempts - 1,
  delayMs: data.delayMs, nextRetryAt: data.nextRetryAt });
const backoffRetry = data => ({ retry: data.attempt, retries: data.maxAttempts,
  delayMs: data.delayMs, nextRetryAt: data.nextRetryAt, backoff: true });
const isBackoff = data => data.kind === "provider_backoff" && (Number.isFinite(data.nextRetryAt) || Number.isFinite(data.delayMs));

function restoredStatus(view) {
  const helpers = helpersOf(view);
  view.status.textContent = view.reconnecting ? "Reconnecting…"
    : view.pendingApprovals ? helpers.some(({ state }) => state === "waiting_approval") ? "Subagent waiting for approval" : "Waiting for approval"
    : view.stopping ? "Stopping…" : view.retry?.text ? view.retry.text
    : view.phase === backgroundWait ? backgroundWait : helperStatus(helpers, serverNow()) || view.phase || "Running…";
  if (view === currentView) renderHelperStrip(helpers);
  view.info = view.pendingApprovals ? "Approval details in the inbox." : "";
  if (view === currentView) renderRunNote();
}

function runTitle(run) {
  const title = state.sessions.find(item => item.id === run.sessionId)?.title || run.label || run.session?.title || "Conversation";
  const project = state.boot.projects.find(item => item.id === run.projectId);
  return [project?.name, title].filter(Boolean).join(" / ");
}

async function focusRun(target, permissions = false) {
  if ($("approval-inbox").open) $("approval-inbox").close();
  if ($("run-cockpit").matches(":popover-open")) $("run-cockpit").hidePopover();
  workbench.exitBrowserFullscreen();
  try {
    const id = target.runId ?? target.id;
    let run = runs.get(id) ?? target;
    if (!run.sessionId && !target.sessionId && id) {
      ({ run } = await request("/api/runs/" + encodeURIComponent(id)));
    }
    const projectId = run.projectId ?? target.projectId;
    const sessionId = run.sessionId ?? target.sessionId;
    if (!sessionId) return notice("This run has no chat yet.", "info");
    if (projectId && projectId !== activeProject()?.id) {
      await changeProject("/api/projects/active", "PUT", { id: projectId });
      if (projectId !== activeProject()?.id) return notice("Could not switch to the run’s project.");
    }
    await openSession(sessionId);
    if (state.session?.id !== sessionId) return;
    if (permissions) return openChatPermissions();
    workbench.activity.dismissOverlay();
    workbench.dismissOverlay();
    updateTimers();
    const deny = target.approvalId && currentView.id === id &&
      currentView.approvals.get(target.approvalId)?.panel.querySelector('[data-action="deny"]:enabled');
    if (deny) {
      deny.focus({ preventScroll: true });
      deny.closest("form").scrollIntoView({ block: "nearest" });
    } else focusComposer();
  } catch (error) { notice(error.message); }
}

let runSummaries = [];
let clockOffset = 0;
function runPhase(run) {
  return run.stopRequested ? "Stopping…" : run.pauseRequested ? "Pausing…"
    : run.phase === "delegating" && run.phaseDetail === backgroundWait ? backgroundWait
    : run.phase !== "approval" && run.subagents?.length ? helperStatus(liveHelpers(run), serverNow())
    : [formatModelName(run.phase || "running"), run.phaseDetail].filter(Boolean).join(" · ");
}

function updateTimers() {
  const now = Date.now() + clockOffset;
  for (const timer of document.querySelectorAll(".run-duration")) {
    timer.textContent = formatDuration(Math.max(0, now - Number(timer.dataset.startedAt)));
  }
  for (const timer of document.querySelectorAll(".tool-elapsed[data-started-at]")) {
    timer.textContent = formatDuration(Math.max(0, Date.now() - Number(timer.dataset.startedAt)));
  }
  updateActivityTimers(document);
  workbench.activity.tick();
  for (const timer of document.querySelectorAll(".approval-countdown")) {
    const seconds = Math.max(0, Math.ceil((Number(timer.dataset.expiresAt) - now) / 1000));
    timer.style.setProperty("--time-left", Math.min(1, seconds * 1000 / Number(timer.dataset.duration)));
    if (seconds) {
      timer.textContent = "Auto-deny in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    } else if (timer.textContent !== "Expired") {
      const panel = timer.closest("form");
      const actions = panel.querySelector(".row-actions");
      if (document.activeElement.closest(".row-actions, .secret-field")?.closest("form") === panel) panel.querySelector(".approval-links button")?.focus();
      for (const control of actions.children) control.disabled = true;
      // An expired form cannot be sent, so it keeps no secret.
      for (const field of panel.querySelectorAll(".secret-field")) {
        field.querySelector("input").value = "";
        setSecretVisibility(field, false);
        for (const control of field.children) control.disabled = true;
      }
      timer.textContent = "Expired";
      panel.querySelector(".approval-error").textContent = "This request expired. Ask the agent to try again.";
    }
  }
}

function updateRunCount(id, count) {
  const counter = $(id);
  if (counter.textContent === String(count)) return;
  counter.textContent = count;
  updateBeacon();
  $("run-announcement").textContent = "Running conversations · " + $("run-count").textContent +
    ". Pending approvals · " + $("approval-count").textContent + ".";
}

function renderCockpit() {
  const list = $("run-list");
  updateRunCount("run-count", runSummaries.length);
  $("run-cockpit-open").setAttribute("aria-label", "Running conversations · " + runSummaries.length);
  for (const card of list.querySelectorAll(".run-card")) {
    if (runSummaries.some(run => run.id === card.dataset.runId)) continue;
    if (card.contains(document.activeElement)) $("run-cockpit-close").focus();
    card.remove();
  }
  if (!runSummaries.length) {
    if (!list.childElementCount) list.append(el("p", "No active runs.", "muted"));
    return;
  }
  list.querySelector(":scope > p")?.remove();
  for (const run of runSummaries) {
    let card = list.querySelector('[data-run-id="' + CSS.escape(run.id) + '"]');
    if (!card) {
      card = el("article", undefined, "run-card");
      card.dataset.runId = run.id;
      const controls = el("div", undefined, "row-actions");
      const jump = button("Open chat", () => focusRun({ runId: run.id }));
      const steer = button("Steer", () => {
        $("run-cockpit").hidePopover();
        const text = field("Instruction", "text", "", { required: true, multiline: true });
        modal("Steer run", "Send instruction", async form => {
          await request("/api/steer", "POST", { id: run.id, text: form.get("text"), mode: "steer" });
          void restoreRuns();
        }, [text], runTitle(runs.get(run.id) ?? run));
      });
      const stop = button("Stop", () => stopRun(runs.get(run.id) ?? run), "danger");
      controls.append(jump, steer, stop);
      card.append(el("strong"), el("span", undefined, "muted"), el("span", undefined, "run-phase"),
        el("span", undefined, "run-duration"), controls);
      list.append(card);
    }
    const [title, model, phase, timer, controls] = card.children;
    title.textContent = runTitle(run);
    card.setAttribute("aria-label", title.textContent);
    for (const control of controls.children) control.setAttribute("aria-label", control.textContent + " · " + title.textContent);
    const modelName = run.telemetry?.model?.model || (typeof run.model === "string" ? run.model : run.model?.model || run.model?.label);
    const cost = run.telemetry?.cost;
    const estimate = cost?.amount != null && (cost.status === "partial" ? "Partial cost " : "Est. cost ") +
      cost.amount + (cost.currency ? " " + cost.currency : "");
    model.textContent = [runtimeNames[run.runtime] || run.runtime, modelName, run.permissionPreset, estimate].filter(Boolean).join(" · ");
    const view = runs.get(run.id);
    phase.textContent = [view?.stopping ? "Stopping…" : view?.reconnecting ? "Reconnecting…" : runPhase(run),
      run.pendingApprovals === 1 ? "1 approval" : (run.pendingApprovals ?? 0) + " approvals",
      (run.guidance?.pending ?? 0) + " queued"].join(" · ");
    timer.dataset.startedAt = run.startedAt;
    const [jump, steer, stop] = controls.children;
    const focused = document.activeElement;
    jump.disabled = !run.sessionId;
    stop.disabled = Boolean(run.stopRequested || view?.stopping);
    steer.disabled = stop.disabled || !run.steering;
    if (controls.contains(focused) && focused.disabled) (jump.disabled ? $("run-cockpit-close") : jump).focus();
  }
  updateTimers();
}

function restoredView(run) {
  const view = newConversationView();
  const after = reloadSequences.get(run.id);
  Object.assign(view, { id: run.id, restored: true, running: true, runtime: run.runtime,
    projectId: run.projectId, kind: run.kind, startedAt: run.startedAt,
    lastSeq: Number.isSafeInteger(after) && after >= 0 && after <= run.lastSeq ? after : run.lastSeq ?? 0,
    runModelLabel: run.model?.model || run.model?.label, runReasoning: run.reasoning });
  view.guidance.start(run.id, run.steering);
  view.guidance.bind(run.sessionId);
  for (const item of run.guidance?.items ?? []) view.guidance.event(item);
  runs.set(run.id, view);
  return view;
}

async function finishRestored(view) {
  if (runs.get(view.id) !== view) return;
  runs.delete(view.id);
  clearRetry(view);
  view.running = view.reconnecting = false;
  if (view === currentView) renderHelperStrip([]);
  clearTimeout(view.transcriptTimer);
  const stopped = view.outcome?.stopped ?? view.stopping;
  view.stopping = false;
  view.guidance.end(stopped);
  view.approvals.clear();
  view.approval.replaceChildren();
  view.pendingApprovals = 0;
  view.preview?.remove();
  view.preview = null;
  const deleting = view.sessionId === state.stopDeleting;
  const id = view.id;
  if (view === currentView) {
    state.busy = state.steer = false;
    state.run = null;
    view.status.textContent = view.info = "";
    delete view.status.dataset.state;
    renderRunNote();
    syncControls();
    // Refresh in place. The selected view owns the queue for the entire
    // follow-up chain, even while another section (e.g. Settings) is open.
    if (view.sessionId && !deleting) {
      try {
        const session = await request("/api/sessions/" + encodeURIComponent(view.sessionId));
        if (view === currentView && view.id === id && !view.running && state.session?.id === session.id) {
          const follow = followingChat($("scroll"));
          state.session = session;
          restoreTerminalState(view, session);
          renderMessages();
          renderRunNote();
          renderModel();
          renderSources();
          if (follow) $("scroll").scrollTop = $("scroll").scrollHeight;
          if (state.view === "chat") {
            updateRoute();
            void threads.shown();
          }
        }
      } catch (error) { runNotice(view, error.message); }
    }
  }
  if (view.id !== id || !followUps.peekFollowUp(view.sessionId)) return;
  // A registry poll can observe completion before the stream delivers its
  // final event. Only launch queued work after a confirmed successful run.
  let outcome = view.outcome;
  if (!outcome && !stopped && !deleting && view === currentView) {
    try {
      const result = await request("/api/runs/" + encodeURIComponent(id), "GET", undefined, false, AbortSignal.timeout(8000));
      outcome = result.run.outcome;
    } catch (error) { runNotice(view, error.message); }
  }
  if (view.id !== id) return;
  const selected = view === currentView && state.session?.id === view.sessionId;
  if (selected && !deleting && outcome?.code === 0 && !outcome.stopped && !outcome.paused) {
    runFollowUp(view);
  } else if (selected || stopped || outcome?.code) followUps.failFollowUps(view.sessionId, outcome?.stopped ?? stopped);
}

let registryTimer;
let registryGeneration = 0;
async function restoreRuns(recoverId) {
  clearTimeout(registryTimer);
  const generation = ++registryGeneration;
  try {
    const { runs: active, limit, now, pendingApprovals } = await request("/api/runs", "GET", undefined, false, AbortSignal.timeout(8000));
    if (generation !== registryGeneration) return;
    if (now) clockOffset = now - Date.now();
    state.runLimit = limit;
    runSummaries = active;
    let refreshList = false;
    let changed = false;
    for (const info of active) {
      const known = runs.get(info.id);
      if (known && !known.restored) continue;
      // A POST can be accepted before its first "started" event arrives.
      if (!known && [...runs.values()].some(view => !view.id && view.projectId === info.projectId)) continue;
      if (known?.sessionId !== info.sessionId && info.sessionId) refreshList = true;
      const view = known ?? restoredView(info);
      if (!known || view.helpers?.length !== (info.subagents?.length ?? 0) || view.pendingApprovals !== info.pendingApprovals || view.steer !== Boolean(info.steering)) changed = true;
      if (view.sessionId !== info.sessionId) view.guidance.bind(info.sessionId);
      Object.assign(view, {
        sessionId: info.sessionId, pendingApprovals: info.pendingApprovals, steer: Boolean(info.steering),
        phase: runPhase(info), helpers: liveHelpers(info), canPause: Boolean(info.canPause), pauseRequested: Boolean(info.pauseRequested || view.pausePending),
      });
      if (!known && Number.isInteger(info.lastSeq) && ["chat", "tool"].includes(info.kind)) void watchRestored(view);
      if (recoverId === info.id && view.sessionId && !state.session && !state.run) {
        state.busy = false;
        await openSession(view.sessionId);
      }
      if (view.sessionId && view.sessionId === state.session?.id) {
        if (view !== currentView) mountConversation(state.session);
        state.steer = view.steer;
        restoredStatus(view);
      }
    }
    for (const [id, view] of runs) {
      if (!view.restored || active.some(run => run.id === id)) continue;
      await finishRestored(view);
      refreshList = changed = true;
    }
    renderCockpit();
    if (pendingApprovals || active.some(run => run.pendingApprovals) || inbox.open || inboxItems.length) void refreshInbox();
    if (refreshList) await refreshSessions();
    else if (changed) renderSessions();
    if (changed || recoverId) syncControls();
    clearPollError("runs");
  } catch (error) {
    if (generation === registryGeneration) pollError("runs", "Could not check running conversations. " + error.message);
  }
  if (generation === registryGeneration && (runs.size || $("run-cockpit").matches(":popover-open") || $("approval-inbox").open)) {
    registryTimer = setTimeout(restoreRuns, 2000);
  }
}

$("run-cockpit").addEventListener("toggle", event => {
  if (event.newState === "open") void restoreRuns();
  else if (document.activeElement === document.body) $("run-cockpit-open").focus();
});
window.addEventListener("focus", () => {
  if (state.boot) void restoreRuns();
});
setInterval(() => {
  if (!document.hidden && (runs.size || inboxItems.length)) updateTimers();
}, 1000);

function resultLimit(result, runtime) {
  if (result.limit) return result.limit;
  if (result.stopReason === "truncated") return { kind: "output", source: "provider", continuable: true };
  if (result.stopReason === "max-turns") return { kind: "turns", source: runtime === "penguin" ? "application" : "provider",
    continuable: true, ...result.turnLimit };
  return null;
}

async function safePause(view) {
  if (view !== currentView || !view.running || view.finished || view.paused || view.pauseRequested) return;
  const id = view.id;
  view.pausePending = true;
  view.pauseRequested = true;
  renderRunNote();
  try {
    await request("/api/pause", "POST", { id });
  } catch (error) {
    if (view.id !== id || !view.running || view.finished || view.paused) return;
    view.pauseRequested = false;
    runNotice(view, error.message);
    if (view === currentView) renderRunNote();
  } finally {
    view.pausePending = false;
  }
}

function activeStrip(view) {
  const strip = el("div", undefined, "autonomy-strip");
  const model = view.runModelLabel || $("model-label").textContent;
  const label = [model, view.runReasoning && effortLabel(view.runReasoning)].filter(Boolean).join(" · ");
  const identity = el("strong", label, "run-model");
  identity.title = label;
  strip.append(identity);
  if (view.turn != null) strip.append(el("span", "Turn " + view.turn + (view.maxTurns > 0 ? "/" + view.maxTurns : "")));
  if (view.autoContinued > 0) strip.append(el("span", `Auto-continue ${view.autoContinued}/${view.autoContinueLimit}`, "run-pill"));
  if (view.recoveryNote) strip.append(el("span", view.recoveryNote, "run-pill recovery"));
  if (view.startedAt != null) {
    const elapsed = el("span", formatDuration(Date.now() - view.startedAt), "muted");
    elapsed.id = "run-elapsed";
    elapsed.setAttribute("aria-hidden", "true");
    strip.append(elapsed);
  }
  const pausing = view.pauseRequested || view.paused;
  const pause = button(pausing ? "Pausing…" : "Safe pause", () => safePause(view), "quiet-button");
  pause.id = "safe-pause";
  pause.disabled = Boolean(pausing || view.finished);
  pause.title = "Finish the current step and pause before starting another action.";
  strip.append(pause);
  return strip;
}

function pausedStrip(paused, command) {
  const form = $("resume-controls").content.firstElementChild.cloneNode(true);
  const { turns, skippedToolCalls } = paused;
  const summary = [];
  if (turns != null) summary.push(turns + (turns === 1 ? " turn" : " turns"));
  if (skippedToolCalls) summary.push(skippedToolCalls + (skippedToolCalls === 1 ? " action skipped" : " actions skipped"));
  form.querySelector(".pause-summary").textContent = summary.join(" · ");
  const reasoning = form.querySelector("select");
  reasoning.onchange = () => {
    $("reasoning-mode").value = reasoning.value;
    $("reasoning-mode").dispatchEvent(new Event("change"));
  };
  const input = form.querySelector("input");
  input.value = paused.instruction ?? "";
  input.oninput = () => { paused.instruction = input.value; };
  form.onsubmit = event => {
    event.preventDefault();
    if ($("resume-run")?.disabled) return;
    command(input.value.trim() || "/continue");
  };
  return form;
}

function runCommand(text) {
  if ($("prompt").value.trim() || pendingAttachments().length) return notice("Save or send your current draft first.", "warning");
  void runChat(text);
}

function renderRunNote() {
  const box = $("run-note");
  const { limit, info, running, paused, loopGuard } = currentView;
  const focusedPause = document.activeElement === $("safe-pause");
  box.replaceChildren();
  if (running && currentView.canPause) {
    box.append(activeStrip(currentView));
    if (focusedPause) $("safe-pause").focus({ preventScroll: true });
  } else if (!running && paused) {
    box.append(pausedStrip(paused, runCommand));
    syncReasoningControls(true);
    if (state.boot) syncDraft();
  } else if (!running && loopGuard) {
    box.append(el("span", "Stopped after repeated identical tool errors. Review the last action before continuing."),
      button("Continue", () => runCommand("/continue")));
  }
  if (running && currentView.gap) box.append(el("span", "Some live updates were missed. The saved chat will refresh when this run ends."));
  if (info) box.append(el("span", info));
  if (limit) {
    const text = limit.kind === "context" ? "This conversation is too long for the model’s context window. Reduce the context before retrying."
      : limit.kind === "output" ? "The provider truncated the response at its output limit."
      : limit.source === "provider" ? "Antigravity reached its own turn limit."
      : "Reached the Penguin turn limit" + (limit.maxTurns ? " (" + limit.maxTurns + " turns)" : "") + ". Adjust it in Settings.";
    box.append(el("span", text));
    if (limit.skippedToolCalls) box.append(el("span", limit.skippedToolCalls === 1 ? "1 proposed action was not run."
      : limit.skippedToolCalls + " proposed actions were not run."));
    if (!running) {
      if (limit.kind === "context") {
        if (runtimeInfo().features.commands) box.append(button("Compact", () => runCommand("/compact")));
        if (activeRuntime() === "penguin") box.append(button("Fork", () => threads.manage(state.session.id, "fork")));
        box.append(button("New chat", () => newChat()));
      } else if (limit.continuable) box.append(button("Continue", () => runCommand("/continue")));
    }
  }
  box.hidden = !box.childElementCount;
}

function runtimeDivider(item, label, settings) {
  const model = settings.runtimeSelection ?? settings.runtimeConfiguration ?? settings.model;
  const divider = el("details", undefined, "runtime-divider");
  const summary = el("summary");
  summary.append(runtimeLogo(item.runtime), el("strong", "Handoff to " + label),
    el("small", [model?.model, model?.effort ?? settings.reasoning].filter(Boolean).join(" · ")), icon("down"));
  divider.append(summary, el("pre", item.content));
  return divider;
}

function renderMessages(anchorIndex, activeReasoning, stopped = false) {
  const scroll = $("scroll");
  const scrollTop = scroll.scrollTop;
  const anchor = anchorIndex === undefined ? undefined : responseNode(anchorIndex);
  const position = anchor?.getBoundingClientRect().top;
  const open = new Map(Array.from($("messages").querySelectorAll("[data-response-key]"), details =>
    [details.dataset.responseKey, reasoningState(details)]));
  const rawMessages = new Map(Array.from($("messages").querySelectorAll("[data-reasoning-key]"),
    node => [node.dataset.reasoningKey, rawCardIndexes(node)]));
  const timeline = state.session?.timeline ?? timelineFallback(state.session?.events);
  const models = savedModels(state.session?.events ?? []);
  currentView.activity = conversationActivity(state.session?.activity);
  const reviews = new Map();
  const restoreActivity = activityDisclosures($("messages"));
  const activities = new Map();
  for (const row of $("messages").querySelectorAll("[data-activity-key]")) {
    const key = row.dataset.activityKey;
    if (!activities.has(key)) activities.set(key, []);
    activities.get(key).push(row);
  }
  const optimistic = currentView.messages.querySelector(":scope > .optimistic");
  const previous = new Map();
  for (const article of currentView.messages.querySelectorAll("article[data-event-index]")) {
    const body = messageBodies.get(article);
    if (body) previous.set(Number(article.dataset.eventIndex), body);
  }
  const focusedAction = currentView.messages.contains(document.activeElement) ? document.activeElement : null;
  const owner = focusedAction?.closest("[data-event-index]");
  const focusIndex = owner && [...owner.querySelectorAll("button, a, summary, [tabindex]")].indexOf(focusedAction);
  const runtime = activeRuntime();
  const kept = retainedTurns(currentView.sealed, currentView.messages, timeline, models, runtime);
  turns.reset(kept);
  for (const { turn, review } of kept) reviews.set(turn, review);
  currentView.sealed = kept;
  const resume = kept.at(-1)?.end ?? 0;
  let cacheable = true;
  let first = resume;
  guidance.reconcile(timeline);
  guidance.show();
  const openTools = new Map();
  let previousTimestamp;
  let previousIndex = 0;
  // The end of a run between two messages means idle time, not work.
  const spent = item => state.session.events?.slice(previousIndex + 1, item.eventIndex)
    .some(event => event.runtimeState && event.runtimeState !== "running") ? NaN
    : Date.parse(item.timestamp) - Date.parse(previousTimestamp);
  const startsRun = item => item.runtimeHandoff || (item.role === "user" && !item.guidance?.id && !item.background);
  let runStart = 0;
  for (let index = resume; index < timeline.length; index++) {
    const item = timeline[index];
    if (item.role === "user") first = index;
    if (item.runtimeHandoff || item.guidance || item.background || item.command || item.attachments?.length ||
        (index === resume && item.role !== "user") || (item.turnId && item.turnId !== (timeline[first].turnId ?? timeline[first].id))) {
      cacheable = false;
    }
    // Guidance and helper deliveries start a new visual turn within the same run.
    if (startsRun(item)) runStart = item.eventIndex;
    if (item.runtimeHandoff) {
      for (const tool of openTools.values()) tool.set("Interrupted");
      openTools.clear();
      previousTimestamp = undefined;
      const segment = state.session.runtimeSegments.find(({ startEventIndex }) => startEventIndex === item.eventIndex);
      turns.divider(runtimeDivider(item, segment.label, segment.settings));
      continue;
    }
    if (item.role === "user") {
      const delivery = appendUser(turns, item, state.session, currentView.activity, previous);
      reviews.set(turns.resolve(), { start: Date.parse(item.timestamp), eventIndex: item.eventIndex, prompt: delivery ?? item.content, changes: [] });
      previousTimestamp = item.timestamp;
      previousIndex = item.eventIndex;
      continue;
    }
    const turn = turns.resolve(item.turnId);
    const block = turns.assistant(turn, item.runtime, modelIdentity(item, models.get(item.eventIndex)));
    const review = reviews.get(turn) ?? { changes: [], eventIndex: item.eventIndex };
    reviews.set(turn, review);
    review.section = turn.section;
    review.end = Date.parse(item.timestamp);
    if (item.changes) review.changes.push(item.changes);
    const step = spent(item);
    if (item.role === "tool") {
      const tracked = group => { addActivityTime(group, step); return group; };
      if (item.activities?.length || (item.runtime ?? activeRuntime()) !== "penguin") {
        const rows = activities.get(activityKey(item));
        if (rows && !item.display) {
          for (const row of rows) {
            const group = appendActivity(block, row, el, icon);
            if (pluginUses.has(row)) includePlugin(turn, pluginUses.get(row), group);
          }
          tracked(openActivity(block, el, icon));
          const warning = storageNotice(item);
          if (warning) block.append(warning);
        } else if (item.activities?.length) {
          tracked(appendSavedActivities(item, block, turn));
        } else includePlugin(turn, { id: item.id, display: item.display }, tracked(appendActivity(block, runtimeActivity(item), el, icon)));
        if (item.timestamp) previousTimestamp = item.timestamp;
        previousIndex = item.eventIndex;
        continue;
      }
      let tool = openTools.get(item.toolCallId);
      if (!tool) {
        tool = toolActivity({ id: item.toolCallId, name: item.name ?? item.display?.title });
        appendActivity(block, tool.row, el, icon);
      }
      includePlugin(turn, { ...tool.call, id: item.toolCallId, display: item.display }, tool.row.closest(".tool-group"));
      const group = tool.row.closest(".tool-group");
      finishTool(tool, item.content, item.changes, item.display);
      if (group) tracked(group);
      const warning = storageNotice(item);
      if (warning) block.append(warning);
      openTools.delete(item.toolCallId);
    } else {
      // External runtimes record their tool summary after the final answer; it does not end the answer.
      let nextIndex = index + 1;
      while (timeline[nextIndex]?.role === "tool" &&
        (timeline[nextIndex].activities?.length || (timeline[nextIndex].runtime ?? activeRuntime()) !== "penguin")) nextIndex++;
      const next = timeline[nextIndex];
      const boundary = next ? startsRun(next)
        : !stopped && !currentView.limit && (!currentView.running || currentView.completed);
      const terminal = boundary && state.session.events?.slice(runStart, next?.eventIndex)
        .findLast(event => event.runtimeState)?.runtimeState;
      const completed = boundary && item.content?.trim() && !item.toolCalls?.length && !item.runtimeInterrupted &&
        (!terminal || terminal === "completed");
      if (!next || startsRun(next)) {
        if (cacheable && completed && !openTools.size && first === (kept.at(-1)?.end ?? 0) &&
            turn.section.parentElement === currentView.messages) {
          const entries = timeline.slice(first, index + 1);
          kept.push({ turn, review, runtime, entries, end: index + 1, models: entries.map(entry => models.get(entry.eventIndex)) });
        } else cacheable = false;
      }
      const final = !item.toolCalls?.length &&
        (next ? startsRun(next) : !currentView.running || currentView.finished || currentView.completed);
      const node = messageNode(item, state.session, { completed, final, previous });
      const group = placeResponse(block, node);
      // A response with text also spent its step writing. That share is unknown.
      if (group && !item.content?.trim()) addActivityTime(group, step);
      if (item.timestamp && previousTimestamp && !turn.header.querySelector(".response-duration")) {
        const elapsed = Date.parse(item.timestamp) - Date.parse(previousTimestamp);
        if (Number.isFinite(elapsed) && elapsed >= 0) {
          const label = el("small", formatDuration(elapsed), "response-duration");
          label.title = "Time since the previous message in this chat";
          turn.header.append(label);
        }
      }
      for (const call of item.toolCalls ?? []) {
        const tool = toolActivity(call);
        tool.call = call;
        tool.proposedAt = Date.parse(item.timestamp);
        openTools.set(call.id, tool);
        appendActivity(block, tool.row, el, icon);
      }
      if (!group && !item.content?.trim() && item.toolCalls?.length) addActivityTime(openActivity(block, el, icon), step);
    }
    if (item.timestamp) previousTimestamp = item.timestamp;
    previousIndex = item.eventIndex;
  }
  const records = [...reviews.values()];
  if (currentView.running && !currentView.finished && !currentView.completed && !stopped) records.pop();
  currentView.activity.turns = records.filter(record => record.section);
  currentView.activity.restores = state.session?.events?.flatMap(event => event.checkpointRestore ?? []);
  workbench.activity.sync(state.session?.id, currentView.activity);
  restoreActivity();
  for (const failure of failedSends.values()) {
    if (failure.key === composerKey()) $("messages").append(failure.node);
  }
  if (optimistic) currentView.messages.append(optimistic);
  if (currentView.preview?.textContent) currentView.messages.append(currentView.preview);
  const reattached = currentView.restored && currentView.running && !currentView.finished;
  for (const tool of openTools.values()) {
    tool.set(reattached ? "Running" : stopped ? "Stopped" : "Interrupted");
    const elapsed = tool.row.querySelector(".tool-elapsed");
    if (reattached && Number.isFinite(tool.proposedAt)) elapsed.dataset.startedAt = tool.proposedAt - clockOffset;
  }
  const latestBlock = $("messages").querySelector(":scope > .chat-turn:last-of-type > .message.assistant");
  if (reattached && latestBlock?.lastElementChild.matches(".tool-group, .plugin-inclusions, .document-cards")) {
    const group = openActivity(latestBlock, el, icon);
    const since = Date.parse(previousTimestamp) - clockOffset;
    startActivity(group, "", Number.isFinite(since) ? since - (elapsedTime(group) ?? 0) : undefined);
  }
  const terminal = state.session?.events?.slice(segmentStart()).findLast((event) => event.runtimeState)?.runtimeState;
  if ((!currentView.running || currentView.finished) && !currentView.limit &&
      !currentView.loopGuard && !currentView.paused && (terminal === "running" || terminal === "failed")) {
    $("messages").append(recoveryNotice(terminal, terminal === "failed" ? "Turn failed. Check the last result before retrying."
      : "Connection interrupted. The runtime may have performed work before the disconnect.", currentView.error));
  } else if (terminal === "cancelled") $("messages").append(recoveryNotice(terminal, "Turn cancelled."));
  if (terminal && !state.busy) $("run-status").textContent = currentView.paused ? "Paused safely"
    : currentView.loopGuard ? "Repeated tool errors" : currentView.limit ? "Limit reached"
    : terminal === "running" ? "Interrupted" : formatModelName(terminal);
  setEmpty(!$("messages").childElementCount);
  turnRail.sync();
  for (const details of $("messages").querySelectorAll("[data-response-key]")) {
    restoreReasoning(details, open.get(details.dataset.responseKey));
  }
  for (const node of $("messages").querySelectorAll("[data-reasoning-key]")) {
    restoreRawCards(node, rawMessages.get(node.dataset.reasoningKey));
  }
  if (anchorIndex !== undefined) {
    const current = responseNode(anchorIndex);
    if (current) {
      restoreReasoning($("messages").querySelector(`[data-response-key="${CSS.escape(current.dataset.reasoningKey)}"]`), activeReasoning);
    }
    if (current && position !== undefined) scroll.scrollTop += current.getBoundingClientRect().top - position;
    else scroll.scrollTop = scrollTop;
  }
  if (focusedAction && document.activeElement === document.body) {
    const replacement = owner && responseNode(owner.dataset.eventIndex);
    const candidate = replacement?.querySelectorAll("button, a, summary, [tabindex]")[focusIndex];
    const same = candidate && candidate.tagName === focusedAction.tagName &&
      candidate.getAttribute("aria-label") === focusedAction.getAttribute("aria-label") &&
      candidate.dataset.messageAction === focusedAction.dataset.messageAction &&
      candidate.dataset.codeAction === focusedAction.dataset.codeAction;
    (focusedAction.isConnected ? focusedAction : same ? candidate : replacement)?.focus({ preventScroll: true });
  }
  syncJump();
}

const slash = { open: false, active: 0, items: [] };

async function loadCommands() {
  const session = state.session?.id;
  const projectId = state.session?.projectId ?? activeProject()?.id;
  if (!session && !projectId) {
    state.commands = [];
    state.commandsKey = "";
    return;
  }
  const key = session ? `session:${session}` : `project:${projectId}`;
  if (state.commandsKey === key) return;
  if (state.commandsLoading) {
    state.commandsPending = key;
    return;
  }
  state.commandsKey = key;
  state.commandsLoading = true;
  try {
    const url = session
      ? `/api/commands?session=${encodeURIComponent(session)}`
      : `/api/commands?projectId=${encodeURIComponent(projectId)}`;
    const { commands } = await request(url);
    state.commands = commands.filter(({ name }) => name !== "model" && name !== "reasoning");
  } catch { state.commands = []; }
  finally {
    state.commandsLoading = false;
    if (state.commandsPending && state.commandsPending !== state.commandsKey) {
      state.commandsPending = "";
      void loadCommands();
    } else state.commandsPending = "";
  }
  if (slash.open) updateSlash();
  updateCommandHint();
}

const mentions = { generation: 0, active: 0, rows: [], timer: undefined, range: null, menu: undefined };

function mentionRange() {
  const input = $("prompt");
  const end = input.selectionStart;
  if (end !== input.selectionEnd) return null;
  const match = /(?:^|\s)@([^\s@]{0,256})$/.exec(input.value.slice(0, end));
  if (!match) return null;
  const start = end - match[1].length - 1;
  if (pendingContext().some(t => t.at < end && t.at + t.text.length > start)) return null;
  return { start, end, query: match[1] };
}

function closeMentions() {
  if (!mentions.range) return;
  clearTimeout(mentions.timer);
  mentions.generation++;
  mentions.range = null;
  mentions.menu = undefined;
  mentions.preferred = null;
  mentions.rows = [];
  $("mention-palette").hidden = true;
  if (!slash.open) promptEditor().removeAttribute("aria-activedescendant");
}

// Rank exact and prefix matches before substrings, then loose subsequences.
// Keep the original order for ties (including the workspace server's ranking).
function rankedMatches(items, query, labels) {
  if (!query) return items;
  function score(value) {
    const text = value?.toLowerCase() ?? "";
    if (text === query) return 0;
    if (text.startsWith(query)) return 1;
    if (text.includes(query)) return 2;
    let offset = 0;
    for (const char of query) {
      offset = text.indexOf(char, offset) + 1;
      if (!offset) return Infinity;
    }
    return 3 + offset / (offset + 1);
  }
  return items.map(item => ({ item, rank: Math.min(...labels(item).map(score)) }))
    .filter(match => Number.isFinite(match.rank)).sort((a, b) => a.rank - b.rank).map(match => match.item);
}

function highlightMatch(value, query) {
  const node = el("span");
  const text = value.toLowerCase();
  const start = text.indexOf(query);
  if (!query) node.textContent = value;
  else if (start >= 0) node.append(value.slice(0, start), el("mark", value.slice(start, start + query.length)), value.slice(start + query.length));
  else {
    let offset = 0;
    for (const char of query) {
      const index = text.indexOf(char, offset);
      if (index < 0) {
        node.textContent = value;
        return node;
      }
      node.append(value.slice(offset, index), el("mark", value.slice(index, index + char.length)));
      offset = index + char.length;
    }
    node.append(value.slice(offset));
  }
  return node;
}

const integrationStatusFallback = {
  active: "Active", off: "Off", "opt-in": "Opt-in required", "needs-trust": "Needs project trust",
  "permission-required": "Permission required", unavailable: "Unavailable",
  "needs-setup": "Needs setup", "vendor-managed": "Managed by runtime",
};
function integrationModel() {
  return state.boot?.integrations ?? null;
}
function integrationStatusLabel(status) {
  return integrationModel()?.statusLabels?.[status] ?? integrationStatusFallback[status] ?? status ?? "";
}
function integrationReasonLabel(reason) {
  if (!reason) return "";
  return integrationModel()?.reasonLabels?.[reason] ?? reasonLabels[reason] ?? "";
}

const integrationStatusOrder = [
  "active", "opt-in", "needs-trust", "permission-required", "needs-setup", "off", "unavailable", "vendor-managed",
];
const integrationKinds = [
  { key: "mcp", label: "MCP servers", icon: "mcp", description: "External servers shared across projects and runtimes." },
  { key: "skills", label: "Skills", icon: "skills", description: "Instructions and slash commands available to chats." },
  { key: "hooks", label: "Hooks", icon: "hook", description: "Shell commands that run on lifecycle events." },
  { key: "plugins", label: "Plugins", icon: "plugin", description: "Installed extensions with explicit permissions." },
];

const statusIcons = {
  active: "check", "opt-in": "hand", "needs-trust": "shield", "permission-required": "shield", "needs-setup": "warning",
  unavailable: "close", error: "close", "vendor-managed": "gear",
};
const attentionStatuses = ["needs-trust", "permission-required", "needs-setup", "unavailable"];

// The one status label used everywhere. Icon, text and tooltip never rely on color alone.
function statusChip(status, reason, label) {
  const key = status || "off";
  const name = label ?? (integrationStatusLabel(key) || key);
  const chip = el("span", name, "status-chip");
  chip.dataset.status = key;
  if (statusIcons[key]) chip.prepend(icon(statusIcons[key]));
  if (reason) {
    chip.dataset.reason = reason;
    chip.title = integrationReasonLabel(reason) || integrationReasonLabel(key) || reason;
    chip.setAttribute("role", "img");
    chip.ariaLabel = chip.title === name ? name : name + ": " + chip.title;
  }
  return chip;
}

function emptyIntegrationCounts() {
  const statuses = integrationModel()?.statuses ?? integrationStatusOrder;
  return Object.fromEntries(statuses.map((status) => [status, 0]));
}

function fallbackIntegrationGroup(kind) {
  const counts = emptyIntegrationCounts();
  const add = (status) => { counts[status] = (counts[status] ?? 0) + 1; };
  let items = [];
  if (state.boot) {
    if (kind === "mcp") {
      items = (state.boot.mcp ?? []).map((server) => {
        const status = server.disabled ? "off" : server.projectOptIn ? "opt-in"
          : server.enabledInProject === false ? "off"
          : server.credentialSource === "required" ? "needs-setup" : "active";
        add(status);
        return { id: "mcp:" + server.name, name: server.name, status, toggleable: true };
      });
    } else if (kind === "skills") {
      items = (state.boot.skills ?? []).map((skill) => {
        const status = skill.enabled === false || skill.state === "untrusted" && skill.reason === "user" ? "off"
          : skill.trusted === false || skill.state === "untrusted" ? "needs-trust" : "active";
        add(status);
        return { id: "skill:" + (skill.id ?? skill.name), name: skill.name ?? skill.id, status, toggleable: true };
      });
    } else if (kind === "hooks") {
      items = (state.boot.hooks ?? []).map((hook, index) => {
        const status = hook.status ?? "active";
        add(status);
        return { id: hook.id ?? "hook:" + index, name: hook.event, status, toggleable: Boolean(hook.toggleable) };
      });
    } else {
      items = (state.boot.plugins ?? []).filter((plugin) => plugin.kind === "penguin").map((plugin) => {
        const granted = (plugin.permissions ?? []).filter((permission) => plugin.grantedPermissions?.includes(permission)).length;
        const status = plugin.error || !plugin.compatible ? "unavailable"
          : !plugin.enabled ? ((plugin.permissions?.length && granted < plugin.permissions.length) ? "permission-required" : "off")
          : "active";
        add(status);
        return { id: "plugin:" + plugin.id, name: plugin.displayName || plugin.name, status, toggleable: true };
      });
    }
  }
  return { items, total: items.length, counts, byRuntime: {} };
}

function integrationGroupFor(kind) {
  const model = integrationModel();
  return model?.[kind] ?? fallbackIntegrationGroup(kind);
}

function integrationItemFor(kind, id) {
  const group = integrationModel()?.[kind];
  return group?.items?.find((item) => item.id === id);
}

function integrationActionMeta(kind) {
  const native = Boolean(state.boot?.native);
  if (kind === "mcp") return native
    ? { label: "Add server", run: () => mcpDialog() }
    : { label: "Open MCP servers", run: () => show("mcp") };
  if (kind === "skills") return native
    ? { label: "Add skill", run: () => { const control = $("add-skill"); if (control && !control.disabled) control.click(); else show("skills"); } }
    : { label: "Open skills", run: () => show("skills") };
  if (kind === "hooks") return native
    ? { label: "Add hook", run: () => hookDialog() }
    : { label: "Open hooks", run: () => show("hooks") };
  return native
    ? { label: "Install plugin", run: () => installPlugin() }
    : { label: "Open plugins", run: () => { show("plugins"); showPluginView("catalog"); } };
}

function integrationSummary(kinds = integrationKinds) {
  let total = 0, active = 0;
  const attention = [];
  for (const { key } of kinds) {
    const { items = [], total: count = 0, counts = {} } = integrationGroupFor(key);
    total += count;
    active += counts.active ?? 0;
    attention.push(...items.filter(item => attentionStatuses.includes(item.status)).map(item => ({ ...item, kind: key })));
  }
  return { total, active, attention };
}

// A plain sentence per page. Counts stay out of headers and the sidebar.
function renderHubState() {
  for (const host of document.querySelectorAll("[data-hub-state]")) {
    const kind = host.dataset.hubState;
    const meta = integrationKinds.find(({ key }) => key === kind);
    const { total, active, attention } = integrationSummary(meta ? [meta] : undefined);
    const noun = meta?.label ?? "Integrations";
    if (attention.length) {
      const pill = button("Needs attention", () => {
        openIntegration(attention[0].kind, attention[0].id);
      }, "attention-pill");
      pill.prepend(icon("warning"));
      pill.title = "Open " + attention[0].name;
      host.replaceChildren(pill, el("span", attention.length === 1 ? attention[0].name + " needs an action before it can be used." : "Some entries need an action before they can be used."));
    } else {
      host.replaceChildren(el("span", !total ? noun + " are not configured yet."
        : active ? noun + " are ready to use." : noun + " are configured but turned off."));
    }
  }
  const pill = document.querySelector("[data-attention-pill]");
  const { attention } = integrationSummary();
  pill.hidden = !attention.length;
  pill.textContent = attention.length ? "Needs attention" : "";
}

/** Share of each status as a ring. The list next to it says the same in words. */
function statusRing(meta, counts, statuses) {
  const total = statuses.reduce((sum, status) => sum + counts[status], 0);
  const ring = el("div", undefined, "status-ring");
  let position = 0;
  const stops = statuses.map(status => {
    const start = position;
    position += counts[status] / total * 100;
    const color = status === "active" ? "var(--success)" : status === "unavailable" ? "var(--danger)"
      : attentionStatuses.includes(status) || status === "opt-in" ? "var(--warning)" : "var(--border-strong)";
    return `${color} ${start.toFixed(2)}% ${position.toFixed(2)}%`;
  });
  if (total) ring.style.setProperty("--ring", `conic-gradient(${stops.join(", ")})`);
  ring.setAttribute("aria-hidden", "true");
  ring.append(icon(meta.icon));
  return ring;
}

function renderIntegrationsOverview() {
  if (!state.boot) return;
  const statuses = integrationModel()?.statuses ?? integrationStatusOrder;
  const { total, active, attention } = integrationSummary();
  for (const meta of integrationKinds) {
    const host = document.querySelector(`[data-settings-integration="${meta.key}"]`);
    if (!host) continue;
    const own = integrationSummary([meta]);
    host.replaceChildren(own.attention.length ? statusChip(own.attention[0].status)
      : statusChip(own.active ? "active" : "off", undefined, own.active ? undefined : own.total ? undefined : "Not configured"));
  }
  const dot = $("integration-status");
  dot.dataset.state = attention.length ? "attention" : active ? "active" : "off";
  dot.title = dot.ariaLabel = attention.length ? "Needs attention" : active ? "Active" : total ? "Off" : "Not configured";
  $("settings-integrations-summary").textContent = !total ? "No integrations are configured yet. Open a category to add or enable one."
    : attention.length ? "Some integrations need an action before they can be used." : "Configured integrations are ready.";
  renderHubState();
  for (const host of document.querySelectorAll(".integrations-overview")) {
    const restore = rowFocus(host, "data-integration-kind");
    host.replaceChildren(...integrationKinds.map((meta) => {
      const counts = integrationGroupFor(meta.key).counts ?? {};
      const shown = statuses.filter((status) => (counts[status] ?? 0) > 0);
      const card = el("article", undefined, "integration-card");
      card.dataset.integrationKind = meta.key;
      const head = el("header", undefined, "integration-card-head");
      const title = button(meta.label, () => show(meta.key), "integration-card-title");
      title.setAttribute("aria-label", "Open " + meta.label);
      head.append(statusRing(meta, counts, shown), title);
      const chips = el("div", undefined, "integration-card-chips");
      if (shown.length) {
        chips.append(...shown.map(status => statusChip(status, undefined, `${integrationStatusLabel(status) || status} · ${counts[status]}`)));
      } else {
        const chip = statusChip("off", undefined, "Not configured");
        chip.title = "Nothing configured yet.";
        chips.append(chip);
      }
      const actionMeta = integrationActionMeta(meta.key);
      const action = button(actionMeta.label, actionMeta.run, "state-action");
      action.dataset.integrationAction = meta.key;
      action.disabled = state.boot.native && meta.key !== "skills" && settingsBusy();
      card.append(head, el("p", meta.description, "muted"), chips, action);
      return card;
    }));
    restore();
  }
  $("hub-attention").hidden = !attention.length;
  $("hub-attention-list").replaceChildren(...attention.map(item => {
    const meta = integrationKinds.find(({ key }) => key === item.kind);
    const row = el("div", undefined, "attention-row");
    const copy = el("div");
    copy.append(el("strong", item.name), el("small", meta.label + " · " + (item.reasonLabel || integrationReasonLabel(item.reason) || integrationStatusLabel(item.status))));
    const trust = item.status === "needs-trust";
    row.append(icon(meta.icon), copy, statusChip(item.status, item.reason),
      button(trust ? "Review trust" : "Open", trust ? manageTrust : () => openIntegration(item.kind, item.id)));
    return row;
  }));
  settingsUi.refresh();
}

// ---- Hub: one filter row per list, and one catalog for every kind -----------
const hubFilters = new Map([["mcp", "all"], ["skills", "all"], ["hooks", "all"]]);
const hubFilterOptions = [["all", "All"], ["active", "Active"], ["attention", "Needs attention"], ["off", "Off"]];
function setHubFilter(view, value) {
  hubFilters.set(view, value);
  if (view === "skills") skills.filter();
  else applyHubFilter(view);
}
function applyHubFilter(view) {
  const host = document.querySelector(`[data-hub-filters="${view}"]`);
  const rows = [...$(view).querySelectorAll("[data-integration-status]")];
  const value = hubFilters.get(view);
  const matches = status => value === "all" || (value === "attention" ? attentionStatuses.includes(status) || status === "opt-in"
    : value === "off" ? ["off", "vendor-managed"].includes(status) : status === value);
  let visible = 0;
  for (const row of rows) {
    row.hidden = !matches(row.dataset.integrationStatus) || row.dataset.searchMiss === "true";
    if (!row.hidden) visible++;
  }
  host.hidden = rows.length < 2 && value === "all";
  const focused = document.activeElement?.dataset?.hubFilter;
  const within = host.contains(document.activeElement);
  host.replaceChildren(...hubFilterOptions.map(([id, label]) => {
    const chip = button(label, () => setHubFilter(view, id), "filter-chip");
    chip.dataset.hubFilter = id;
    chip.setAttribute("aria-pressed", String(id === value));
    return chip;
  }), ...(rows.length && !visible ? [el("span", "No entries match this filter.", "muted")] : []));
  if (within) (host.querySelector(`[data-hub-filter="${focused}"]`) ?? host.querySelector('[aria-pressed="true"]'))?.focus();
}

const integrationToggle = $("integrations-toggle");
const integrationLinks = $("integration-links");
integrationToggle.onclick = () => {
  integrationLinks.hidden = !integrationLinks.hidden;
  integrationToggle.ariaExpanded = String(!integrationLinks.hidden);
};
for (const tab of $("integration-hub").querySelectorAll("nav button")) {
  const link = button(tab.textContent.trim(), () => tab.click(), "quiet-button");
  link.dataset.hubTarget = tab.dataset.view ?? "catalog";
  integrationLinks.append(link);
}

function showHubCatalog(open) {
  $("integrations-title").textContent = open ? "Catalog" : "Integrations";
  $("integrations-title").nextElementSibling.hidden = open;
  const target = open ? "catalog" : state.view;
  for (const link of integrationLinks.children) {
    if (link.dataset.hubTarget === target) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("hub-overview").hidden = open;
  $("hub-catalog").hidden = !open;
  const overview = $("integration-hub").querySelector('[data-view="integrations"]');
  if (open) {
    overview.removeAttribute("aria-current");
    $("hub-catalog-tab").setAttribute("aria-current", "page");
  } else {
    $("hub-catalog-tab").removeAttribute("aria-current");
    if (state.view === "integrations") overview.setAttribute("aria-current", "page");
  }
}
$("hub-catalog-tab").onclick = () => {
  show("integrations");
  showHubCatalog(true);
  catalogUi.open();
};
function catalogSources() {
  const entry = (symbol, title, description, label, run, native = false) => {
    const card = el("article", undefined, "catalog-card");
    const open = button(label, run);
    if (native) open.dataset.catalogNative = "";
    card.append(icon(symbol), el("strong", title), el("p", description, "muted"), open);
    return card;
  };
  const plugins = view => () => { show("plugins"); showPluginView(view); };
  return [
    entry("mcp", "MCP servers", "Hosted and local servers with their transport, sign-in and permissions.", "Browse MCP servers",
      () => { show("mcp"); showMcpCatalog(true); }),
    entry("plugin", "Plugins", "Skills, agents, hooks and servers bundled by their authors.", "Browse plugins", plugins("catalog")),
    entry("claude", "Claude Code", "Review plugins already installed for Claude Code and import a copy.", "Import from Claude Code", plugins("claude")),
    entry("skills", "Skill files", "Preview a SKILL.md from disk before enabling it.", "Import skill…", () => { show("skills"); importSkill(); }, true)];
}
const catalogUi = mountCatalog({ modelFamilyLogo, hosts: document.querySelectorAll("[data-catalog-host]"), el, button, icon, statePanel, request,
  native: () => Boolean(state.boot?.native), sources: catalogSources,
  install: {
    async theme(entry) {
      await renderAppearance.themes.applied(entry.id);
      return renderAppearance.themes.currentName() === entry.name ? "Installed and in use."
        : "Installed and set for " + entry.theme.appearance + " mode.";
    },
    async mcp(entry) {
      await reloadBoot();
      return "Added. No project uses it yet. Choose Manage to enable " + entry.name + " for a project.";
    },
    async plugin() {
      await reloadBoot();
      return "Installed. Choose Manage to review its permissions and enable it.";
    },
    async skill() {
      await reloadBoot();
      return "Installed and enabled.";
    },
  },
  manage(entry) {
    if (entry.kind === "theme") {
      renderAppearance.themes.choose(entry.id);
      return $("theme-status").textContent;
    }
    if (entry.kind !== "model") return void openIntegration({ mcp: "mcp", plugin: "plugins", skill: "skills" }[entry.kind], entry.kind + ":" + entry.id);
    const { providerName, baseUrl, modelId } = entry.configuration;
    const host = new URL(baseUrl).host;
    const profile = profiles().find(item => URL.canParse(item.baseUrl) && new URL(item.baseUrl).host === host);
    providerDialog(profile, { suggestion: { label: providerName, baseUrl, model: modelId }, onSaved() {
      notice(entry.name + " was set up.", "success");
      catalogUi.open();
    } });
  },
});

function mcpStepper(server) {
  const item = integrationItemFor("mcp", "mcp:" + server.name);
  const runtime = integrationModel()?.defaultRuntime ?? "penguin";
  const runtimeLabel = runtimeNames[runtime] ?? (runtime ? runtime.charAt(0).toUpperCase() + runtime.slice(1) : "Penguin");
  const scope = server.scope ?? (server.custom ? "project" : "config");
  const scopeLabel = scope === "global" ? "Server (global)" : scope === "project" ? "Server (this project)" : "Server (penguin.json)";
  const serverResult = server.disabled ? { status: "off", reason: "disabled" } : { status: "active" };
  let projectResult;
  if (server.disabled) projectResult = { status: "off", reason: "disabled" };
  else if (server.projectOptIn) projectResult = { status: "opt-in", reason: "opt-in" };
  else if (item?.status === "needs-trust") projectResult = { status: "needs-trust", reason: "untrusted" };
  else if (server.enabledInProject === false) projectResult = { status: "off", reason: "user" };
  else projectResult = { status: "active" };
  const runtimeResult = item?.runtimes?.[runtime] ?? (item
    ? { status: item.status, reason: item.reason }
    : { status: projectResult.status, reason: projectResult.reason });
  const steps = [
    ["server", scopeLabel, serverResult],
    ["project", "Active in this project", projectResult],
    ["runtime", `Available in runtime ${runtimeLabel}`, runtimeResult],
  ];
  const list = el("ol", undefined, "mcp-stepper");
  list.setAttribute("aria-label", server.name + " availability");
  for (const [key, label, result] of steps) {
    const status = result?.status ?? "off";
    const step = el("li", undefined, "mcp-step");
    step.dataset.step = key;
    step.dataset.status = status;
    step.append(el("span", label, "mcp-step-label"), statusChip(status, result?.reason));
    list.append(step);
  }
  // Offer the fix on the first step that stops the server, and only there.
  const blocked = [...list.children].find(step => step.dataset.status !== "active");
  const fix = blocked && mcpStepAction(server, blocked.dataset.step, blocked.dataset.status);
  if (fix) blocked.append(fix);
  return list;
}

function mcpStepAction(server, step, status) {
  if (status === "needs-trust") return button("Review trust", manageTrust, "step-action");
  if (!state.boot.native) return null;
  const custom = (server.scope ?? (server.custom ? "project" : "config")) !== "config";
  if (step === "server") return custom ? editorButton("Enable server", () =>
    save({ kind: "toggleMcp", name: server.name }).catch(error => notice(error.message)), "step-action") : null;
  if (step === "project" && ["opt-in", "off"].includes(status) && server.scope === "global" && activeProject()) {
    return editorButton("Enable here", async event => {
      event.currentTarget.disabled = true;
      try {
        await request("/api/capabilities", "PATCH", { runtime: "penguin", id: "mcp:" + server.name, projectId: activeProject().id, enabled: true });
        await reloadBoot();
      } catch (error) {
        notice(error.message);
        renderServers();
        syncControls();
      }
    }, "step-action");
  }
  if (status === "needs-setup" && custom) return editorButton("Add credential…", () => mcpDialog(server), "step-action");
  return null;
}

/** Availability of one server in every runtime, with the reason when it is not available. */
function runtimeMatrix(server) {
  const item = integrationItemFor("mcp", "mcp:" + server.name);
  const entries = state.runtimes.filter(({ id }) => item?.runtimes?.[id]);
  if (!entries.length) return null;
  const details = el("details", undefined, "runtime-matrix");
  details.open = openMatrices.has(server.name);
  details.ontoggle = () => details.open ? openMatrices.add(server.name) : openMatrices.delete(server.name);
  const table = el("table");
  const body = el("tbody");
  body.append(...entries.map(({ id, label }) => {
    const { status, reason } = item.runtimes[id];
    const row = el("tr");
    row.dataset.runtime = id;
    const name = el("th", label);
    name.scope = "row";
    name.prepend(runtimeLogo(id));
    const cell = el("td");
    cell.append(statusChip(status, reason));
    row.append(name, cell, el("td", integrationReasonLabel(reason) || (status === "active" ? "Available to chats in this runtime" : ""), "muted"));
    return row;
  }));
  table.append(el("caption", server.name + " in each runtime", "sr-only"), body);
  details.append(el("summary", "Runtime availability"), table,
    button("Change runtime access", () => { $("mcp").querySelector(".capability-panel")?.scrollIntoView({ block: "start" }); $("mcp").querySelector(".capability-panel .runtime-tab")?.focus({ preventScroll: true }); }, "quiet-button"));
  return details;
}
const openMatrices = new Set();

function paletteSymbol(item, fallback) {
  const ref = typeof item?.icon === "string" ? item.icon : "";
  if (/^i-[a-z0-9-]+$/.test(ref) && document.getElementById(ref)) return ref.slice(2);
  return fallback;
}

function focusIntegrationTarget(view, integrationId) {
  const viewNode = $(view);
  if (!viewNode) return false;
  const raw = String(integrationId ?? "");
  const name = raw.includes(":") ? raw.slice(raw.indexOf(":") + 1) : raw;
  const candidates = [];
  if (raw) {
    candidates.push(viewNode.querySelector('[data-capability="' + CSS.escape(raw) + '"]'));
    candidates.push(viewNode.querySelector('[data-integration="' + CSS.escape(raw) + '"]'));
  }
  if (name) {
    if (view === "mcp") candidates.push(viewNode.querySelector('[data-server="' + CSS.escape(name) + '"]'));
    else if (view === "plugins") candidates.push(viewNode.querySelector('[data-plugin="' + CSS.escape(name) + '"]'));
    else if (view === "skills") candidates.push(viewNode.querySelector('[data-skill="' + CSS.escape(name) + '"]'));
  }
  const row = candidates.find(Boolean);
  if (!row) return false;
  for (const previous of document.querySelectorAll(".integration-target")) previous.classList.remove("integration-target");
  row.classList.add("integration-target");
  if (!row.matches("button, a[href], input, select, textarea, summary")) row.tabIndex = -1;
  row.scrollIntoView({ block: "center" });
  row.focus({ preventScroll: true });
  return true;
}

function openIntegration(view, integrationId) {
  if (!["mcp", "skills", "hooks", "plugins"].includes(view)) return;
  show(view);
  if (view === "mcp") showMcpCatalog(false);
  if (view === "plugins") showPluginView("installed");
  // A filter must not hide the row this link points to.
  if (view === "skills" && $("skills-search").value) {
    $("skills-search").value = "";
    skills.filter();
  }
  if (hubFilters.has(view) && hubFilters.get(view) !== "all") setHubFilter(view, "all");
  if (focusIntegrationTarget(view, integrationId)) return;
  // Capability panels and skills render asynchronously after the view opens.
  let attempts = 0;
  const timer = setInterval(() => {
    if (state.view !== view || focusIntegrationTarget(view, integrationId) || ++attempts > 25) clearInterval(timer);
  }, 80);
}

function insertComposerCommand(name) {
  show("chat");
  const input = $("prompt");
  const prefix = "/" + name + " ";
  if (prefix.length + input.value.length > input.maxLength) return notice("Shorten the draft before inserting a command.");
  input.value = prefix + input.value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  focusComposer();
}

const layoutActions = layoutCommands($);

function paletteCommands() {
  const items = [];
  function add(id, label, run, sublabel = "", symbol = "right") {
    items.push({ id: "action:" + id, label, sublabel, run, symbol });
  }
  if (!$("new").disabled) add("new", "New chat", () => newChat(true), shortcut("newChat"), "new-chat");
  if (!$("thread-picker-open").disabled) add("browse", "Browse chats", threads.picker, "Search and filter", "archive");
  for (const action of layoutActions) {
    if (action.available()) add(action.id, action.label, action.run, action.key ? shortcut(action.key) : action.id === "new-worktree" ? "Git" : "Layout", action.symbol);
  }
  if (state.view === "chat") add("detail", "Cycle transcript detail · " + transcriptDetail, cycleDetailLevel, shortcut("detail"), "details");
  for (const view of document.querySelectorAll("main > .view")) {
    const nav = document.querySelector('[data-view="' + view.id + '"]');
    if (nav?.disabled) continue;
    const label = nav?.querySelector("span:last-of-type")?.textContent ?? $(view.id + "-title")?.textContent;
    if (label) add(view.id, label, () => show(view.id), "Go to view");
  }
  for (const control of $("settings-categories").querySelectorAll("[data-settings]")) {
    add("settings:" + control.dataset.settings, control.textContent.trim(), () => {
      selectSettings(control.dataset.settings);
      show("settings");
      control.focus();
    }, "Settings", "gear");
  }
  for (const tab of document.querySelectorAll('.wb-top [role="tab"]')) {
    add(tab.id, tab.getAttribute("aria-label") ?? tab.textContent.trim(), () => workbench.reveal(tab.id.slice(4)), destinationOf(tab.id.slice(4)), "workbench");
  }
  for (const command of state.commands) {
    if ((!runtimeInfo()?.features.commands && command.name !== "continue") || (command.requiresSession && !state.session?.id)) continue;
    add("/" + command.name, "/" + command.name, () => insertComposerCommand(command.name), displayText(command.label), "chat");
  }
  return items;
}

// Only route to known controls. In particular a command hit may fill the
// composer, but cannot execute arbitrary server-provided actions.
function paletteHit(kind, item, commands) {
  const payload = item.payload ?? {};
  const { chatId, filePath, command, settingsSection, anchor, view, integrationId, status, reason } = payload;
  const label = displayText(item.label);
  const sublabel = displayText(item.snippet || item.sublabel);
  if (kind === "commands") {
    const name = typeof command === "string" ? command : "";
    if (!name || name.length > 128 || /[\s\x00-\x1f]/.test(name)) return null;
    const existing = commands.find(action => action.id === "action:/" + name);
    if (existing) return existing;
    if (!runtimeInfo()?.features.commands && name !== "continue") return null;
    return { id: "action:/" + name, kind: "command", command: name, label: label || "/" + name,
      sublabel: sublabel || displayText(item.sublabel), symbol: paletteSymbol(item, "chat"),
      run: () => insertComposerCommand(name) };
  }
  if (kind === "messages" && routeChatId.test(chatId ?? "") && Number.isSafeInteger(payload.eventIndex) && payload.eventIndex >= 0) {
    const { eventIndex } = payload;
    return { id: `message:${chatId}:${eventIndex}`, kind: "message", chatId, eventIndex, label,
      sublabel: displayText(item.sublabel), snippet: displayText(item.snippet), symbol: paletteSymbol(item, "chat") };
  }
  if (kind === "threads" && routeChatId.test(chatId ?? "")) {
    return { id: "chat:" + chatId, kind: "chat", chatId, label, sublabel, symbol: paletteSymbol(item, "chat") };
  }
  if (kind === "files" && typeof filePath === "string" && filePath) {
    return { id: "file:" + filePath, kind: "file", filePath, label, sublabel, symbol: paletteSymbol(item, "file") };
  }
  if (kind === "settings" && typeof settingsSection === "string" && routeSection.test(settingsSection)) {
    const safeAnchor = typeof anchor === "string" && routeAnchor.test(anchor) ? anchor : null;
    const id = "action:settings:" + settingsSection + (safeAnchor ? ":" + safeAnchor : "");
    return { id, kind: "settings", settingsSection, anchor: safeAnchor, label, sublabel,
      symbol: paletteSymbol(item, "gear"), run() {
        show("settings", { push: false });
        selectSettings(settingsSection, safeAnchor);
      } };
  }
  if (kind === "integrations" && ["mcp", "skills", "hooks", "plugins"].includes(view)
      && typeof integrationId === "string" && integrationId) {
    const statusKey = typeof status === "string" ? status : "";
    const reasonKey = typeof reason === "string" ? reason : "";
    return { id: item.id, kind: "integration", view, integrationId, status: statusKey,
      statusLabel: integrationStatusLabel(statusKey), reason: reasonKey || null,
      reasonLabel: integrationReasonLabel(reasonKey), label, sublabel,
      symbol: paletteSymbol(item, view === "plugins" ? "plugin" : view === "hooks" ? "hook" : view),
      run: () => openIntegration(view, integrationId) };
  }
  return null;
}

function mountCommandPalette() {
  const dialog = $("command-palette");
  const input = $("command-query");
  const results = $("command-results");
  const empty = $("command-empty");
  const status = $("command-status");
  const modes = [...$("command-modes").children];
  const storageKey = () => "penguin-palette:" + activeProject()?.id;
  let timer, controller, selected, options = [];
  function cancel() {
    clearTimeout(timer);
    controller?.abort();
  }
  function recentRecord(item) {
    if (item.kind === "chat" || (typeof item.id === "string" && item.id.startsWith("chat:"))) {
      return { id: item.id, label: item.label };
    }
    const record = { id: item.id, label: item.label, sublabel: item.sublabel ?? "", symbol: item.symbol ?? "", kind: item.kind ?? "" };
    for (const key of ["filePath", "settingsSection", "anchor", "view", "integrationId",
      "status", "statusLabel", "reason", "reasonLabel", "command"]) {
      if (typeof item[key] === "string" && item[key]) record[key] = item[key];
    }
    return record;
  }
  function storedRecents() {
    return sessionsLoaded ? cleanPaletteRecents(storageKey(), state.sessions) : recentItems(storageKey());
  }
  function recentPaletteItem(entry) {
    if (!entry || typeof entry.id !== "string" || typeof entry.label !== "string" || !entry.label) return null;
    const id = entry.id;
    const label = displayText(entry.label);
    const sublabel = typeof entry.sublabel === "string" ? displayText(entry.sublabel) : "";
    const symbol = typeof entry.symbol === "string" && /^[a-z0-9-]+$/.test(entry.symbol) ? entry.symbol : null;
    if (id.startsWith("chat:") || entry.kind === "chat") {
      const chatId = id.startsWith("chat:") ? id.slice(5) : (typeof entry.chatId === "string" ? entry.chatId : "");
      if (!routeChatId.test(chatId)) return null;
      return { id: "chat:" + chatId, kind: "chat", chatId, label, sublabel: "", symbol: symbol ?? "chat" };
    }
    if (id.startsWith("file:") || entry.kind === "file") {
      const filePath = safeRouteFilePath(typeof entry.filePath === "string" ? entry.filePath : id.slice(5));
      if (!filePath) return null;
      return { id: "file:" + filePath, kind: "file", filePath, label, sublabel, symbol: symbol ?? "file" };
    }
    if (entry.kind === "command" || id.startsWith("action:/")) {
      const command = typeof entry.command === "string" ? entry.command : id.slice("action:/".length);
      if (!command || command.length > 128 || /[\s\x00-\x1f]/.test(command)) return null;
      return { id: "action:/" + command, kind: "command", command, label: label || "/" + command,
        sublabel, symbol: symbol ?? "chat", run: () => insertComposerCommand(command) };
    }
    if (entry.kind === "settings" || id.startsWith("action:settings:")) {
      const parsed = typeof entry.settingsSection === "string" ? [entry.settingsSection, entry.anchor ?? ""]
        : id.slice("action:settings:".length).split(":");
      const [section, anchor] = parsed;
      if (!routeSection.test(section ?? "")) return null;
      const safeAnchor = typeof anchor === "string" && routeAnchor.test(anchor) ? anchor : null;
      return { id: "action:settings:" + section + (safeAnchor ? ":" + safeAnchor : ""), kind: "settings",
        settingsSection: section, anchor: safeAnchor, label, sublabel, symbol: symbol ?? "gear",
        run() {
          show("settings", { push: false });
          selectSettings(section, safeAnchor);
        } };
    }
    if (id.startsWith("integration:") && ["mcp", "skills", "hooks", "plugins"].includes(entry.view)
        && typeof entry.integrationId === "string" && entry.integrationId) {
      const statusKey = typeof entry.status === "string" ? entry.status : "";
      const reasonKey = typeof entry.reason === "string" ? entry.reason : "";
      return { id, kind: "integration", view: entry.view, integrationId: entry.integrationId,
        status: statusKey, statusLabel: integrationStatusLabel(statusKey), reason: reasonKey || null,
        reasonLabel: integrationReasonLabel(reasonKey), label, sublabel,
        symbol: symbol ?? (entry.view === "plugins" ? "plugin" : entry.view === "hooks" ? "hook" : entry.view),
        run: () => openIntegration(entry.view, entry.integrationId) };
    }
    if (id.startsWith("action:")) {
      const action = id.slice("action:".length);
      if (action === "new") {
        return { id, kind: "view", label, sublabel, symbol: symbol ?? "new-chat",
          run: () => { if (!$("new").disabled) void newChat(true); } };
      }
      if (action === "browse") {
        return { id, kind: "view", label, sublabel, symbol: symbol ?? "archive", run: threads.picker };
      }
      const layout = layoutActions.find(item => item.id === action);
      if (layout) return layout.available() ? { ...layout, id, kind: "view", sublabel } : null;
      if (/^tab-[a-z0-9-]+$/.test(action)) {
        const name = action.slice(4);
        if (!$("tab-" + name)) return null;
        return { id, kind: "workbench", label, sublabel, symbol: symbol ?? "workbench",
          run: () => workbench.reveal(name) };
      }
      if (routeSection.test(action) && $(action)?.matches("main > .view")) {
        if (document.querySelector('[data-view="' + action + '"]')?.disabled) return null;
        return { id, kind: "view", view: action, label, sublabel, symbol: symbol ?? "right",
          run: () => show(action) };
      }
    }
    return null;
  }
  function projects() {
    const rows = (state.boot?.projects ?? []).filter(project => project.active || (state.boot.native && !navigationLocked())).map(project => ({
      id: "project:" + project.id, kind: "project", label: displayText(project.name), symbol: "folder",
      sublabel: project.active ? "Current project" : displayText(project.workspace),
      run: () => {
        if (project.active) return show("chat");
        void changeProject("/api/projects/active", "PUT", { id: project.id }).catch(error => notice(error.message));
      },
    }));
    if (!$("add-project").disabled) rows.push({ id: "action:add-project", label: "New project…", symbol: "folder", run: () => $("add-project").click() });
    if (activeProject()) rows.push({ id: "action:trust", label: "Review project trust", symbol: "shield", run: manageTrust });
    return rows;
  }
  function liveActions() {
    return [
      ...inboxItems.map(item => ({ id: "approval:" + item.id, label: "Approval · " + displayText(item.tool),
        sublabel: runTitle(item), symbol: "shield", run: () => focusRun({ ...item, approvalId: item.id }) })),
      ...runSummaries.map(run => ({ id: "run:" + run.id, label: runTitle(run),
        sublabel: runPhase(run), symbol: "usage", run: () => focusRun(run) })),
      { id: "action:inbox", label: "Approval inbox", symbol: "shield", run: () => $("approval-inbox-open").click() },
      { id: "action:cockpit", label: "Running conversations", symbol: "usage", run: () => {
        workbench.dismissOverlay();
        $("run-cockpit-open").click();
      } },
    ];
  }
  function context() {
    const scope = $("command-scope");
    scope.replaceChildren();
    function segment(label, prefix) {
      if (!label) return;
      if (scope.childElementCount) scope.append("›");
      scope.append(button(label, () => setQuery(prefix), "quiet-button"));
    }
    const project = activeProject();
    segment(displayText(project?.name) || "Projects", "~");
    segment(state.view === "chat" ? displayText(sessionInProject(project)?.title) || "Chats" : $("breadcrumb-area").textContent,
      state.view === "settings" ? ":" : state.view === "chat" ? "#" : ">");
    segment($("breadcrumb-stage").textContent, ">Workbench");
    segment(displayText(workbench.route.filePath), "@");
  }
  async function copyLink(item) {
    const id = item.id;
    const params = new URLSearchParams();
    const noLink = () => { status.textContent = "No link for this item."; };
    if (typeof id !== "string") return noLink();
    const project = activeProject();
    const projectId = id.startsWith("project:") ? id.slice(8) : project?.id;
    if (projectId !== undefined) {
      if (typeof projectId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(projectId)) return noLink();
      params.set("projectId", projectId);
    }
    let view = "chat";
    if (id.startsWith("chat:")) {
      const chatId = id.slice(5);
      if (!routeChatId.test(chatId)) return noLink();
      params.set("chatId", chatId);
    } else if (id.startsWith("file:") || id.startsWith("action:tab-")) {
      const chatId = sessionInProject(project)?.id;
      if (chatId !== undefined) {
        if (typeof chatId !== "string" || !routeChatId.test(chatId)) return noLink();
        params.set("chatId", chatId);
      }
      const tab = id.startsWith("file:") ? "files" : id.slice(11);
      if (!$("tab-" + tab)?.matches('.wb-top [role="tab"]')) return noLink();
      params.set("workbenchTab", tab);
      if (tab === "details") params.set("details", "open");
      if (id.startsWith("file:")) {
        const path = safeRouteFilePath(id.slice(5));
        if (!path) return noLink();
        params.set("filePath", path);
      }
    } else if (id.startsWith("action:settings:")) {
      view = "settings";
      const [, , section, anchor, extra] = id.split(":");
      if (!routeSection.test(section) || (anchor !== undefined && !routeAnchor.test(anchor)) || extra !== undefined) return noLink();
      params.set("settingsSection", section);
      if (anchor) params.set("anchor", anchor);
    } else if (id.startsWith("action:") && $(id.slice(7))?.matches("main > .view")) view = id.slice(7);
    else if (!id.startsWith("project:")) return noLink();
    const link = "#" + view + (params.size ? "?" + params : "");
    try {
      if (window.penguinDesktop?.copyCode) await window.penguinDesktop.copyCode(link);
      else await navigator.clipboard.writeText(link);
      status.textContent = "Link copied.";
    } catch { status.textContent = "Could not copy the link."; }
  }
  function choose(item, secondary = false) {
    if (!item) return;
    if (item.prefix) return setQuery(item.prefix);
    const id = item.kind === "message" ? "chat:" + item.chatId : item.id;
    if (!/^(run|approval):/.test(id)) {
      const record = item.kind === "project" || item.kind === "message" ? { id, label: item.label } : recentRecord(item);
      saveRecent(storageKey(), [record, ...recentItems(storageKey()).filter(entry => entry?.id !== id)]);
    }
    dialog.close();
    if (secondary && id.startsWith("chat:")) return threads.manage(id.slice(5));
    if (secondary && id.startsWith("file:")) return workbench.openFile(id.slice(5), true);
    if (item.kind === "message") void openSession(item.chatId, item.eventIndex, { findQuery: input.value.trim() });
    else if (item.run) item.run();
    else if (id.startsWith("file:")) workbench.openFile(id.slice(5));
    else if (id.startsWith("chat:")) void openSession(id.slice(5));
  }
  function select(index) {
    if (!options.length) return;
    if (options[selected]) options[selected].node.ariaSelected = "false";
    selected = (index + options.length) % options.length;
    const { node } = options[selected];
    node.ariaSelected = "true";
    input.setAttribute("aria-activedescendant", node.id);
    node.scrollIntoView({ block: "nearest" });
  }
  function render(groups, query, message, preserve = false) {
    const previous = preserve && options[selected]?.item.id;
    input.removeAttribute("aria-activedescendant");
    results.replaceChildren();
    options = [];
    selected = -1;
    const seen = new Set();
    for (const [heading, rows] of groups) {
      const group = el("div");
      group.role = "group";
      group.ariaLabel = heading;
      const labelNode = el("p", heading, "palette-group");
      labelNode.setAttribute("role", "presentation");
      group.append(labelNode);
      for (const item of rows) {
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        const node = el("div", undefined, "command-option");
        node.id = "command-option-" + options.length;
        node.role = "option";
        node.ariaSelected = "false";
        node.dataset.id = item.id;
        if (item.kind) node.dataset.kind = item.kind;
        node.title = item.label;
        node.append(icon(item.symbol || "search"), highlightMatch(item.label, query));
        if (item.sublabel) node.append(highlightMatch(item.sublabel, query));
        if (item.snippet) node.append(highlightMatch(item.snippet, query));
        if (item.statusLabel) {
          const chip = el("small", item.statusLabel, "status-chip");
          chip.dataset.status = item.status ?? "";
          if (item.reasonLabel) chip.title = chip.ariaDescription = item.reasonLabel;
          node.append(chip);
        }
        node.onmousedown = event => event.preventDefault();
        node.onclick = () => choose(item);
        options.push({ node, item });
        group.append(node);
      }
      if (group.childElementCount > 1) results.append(group);
    }
    select(Math.max(0, options.findIndex(option => option.item.id === previous)));
    input.setAttribute("aria-expanded", String(options.length > 0));
    status.textContent = message || (options.length ? options.length + (options.length === 1 ? " result" : " results") : "No results found.");
    if (!options.length) {
      empty.textContent = message === "Searching…" ? "Loading results…" : "Try another search or mode.";
      empty.hidden = false;
    } else {
      empty.textContent = "";
      empty.hidden = true;
    }
  }
  function update() {
    cancel();
    const prefix = modes.find(mode => input.value.startsWith(mode.dataset.prefix))?.dataset.prefix ?? "";
    const query = input.value.slice(prefix.length).trim().toLowerCase();
    for (const mode of modes) mode.ariaPressed = String(prefix === mode.dataset.prefix);
    const rank = rows => rankedMatches(rows, query, item => [item.label, item.sublabel]);
    const groups = [];
    if (prefix === "~" || prefix === "!") {
      results.ariaBusy = "false";
      return render([[prefix === "~" ? "Projects" : "Runs and approvals", rank(prefix === "~" ? projects() : liveActions())]], query);
    }
    if (prefix === "?") {
      const help = modes.filter(mode => mode.dataset.prefix !== "?").map(mode => ({
        id: mode.dataset.prefix, prefix: mode.dataset.prefix, label: mode.textContent.trim(), symbol: "search" }));
      help.push({ id: "action:keys", label: "Keyboard shortcuts", symbol: "right", run: showShortcuts });
      results.ariaBusy = "false";
      return render([["Choose a mode or type its prefix", rank(help)]], query);
    }
    const commands = paletteCommands();
    const chats = state.sessions.filter(item => !item.archived).map(item => {
      const status = sessionStatus(item);
      return { id: "chat:" + item.id, kind: "chat", chatId: item.id, label: displayText(item.title || "New chat"),
        symbol: "chat", sublabel: displayText(item.tags?.join(" · ")), status,
        statusLabel: { running: "Running", approval: "Approval", unread: "Unread", error: "Failed", done: "Completed" }[status] };
    });
    if (!prefix && !query) {
      const available = new Map([...commands, ...chats, ...projects(), ...liveActions()].map(item => [item.id, item]));
      const recent = storedRecents().map(entry => available.get(entry?.id) ?? recentPaletteItem(entry)).filter(Boolean);
      groups.push(["Recent", recent]);
    }
    const actions = rank(commands);
    if (prefix === "/") groups.push(["Skills and commands", actions.filter(item => item.id.startsWith("action:/"))]);
    if (prefix === ":") groups.push(["Settings", actions.filter(item => item.id.startsWith("action:settings:"))]);
    if (!prefix || prefix === ">") groups.push(["Commands", prefix ? actions : actions.slice(0, 6)]);
    if (!prefix || prefix === "#") groups.push(["Chats", rank(chats).slice(0, prefix ? 40 : 6)]);
    const projectId = activeProject()?.id;
    const kinds = { "@": "files", "#": "threads", ">": "commands", "/": "commands,integrations", ":": "settings" };
    const load = projectId && (query || (prefix && prefix !== "@"));
    render(groups, query, load ? "Searching…" : prefix === "@" ? "Type a file name or path." : "");
    results.ariaBusy = String(Boolean(load));
    if (!load) return;
    controller = new AbortController();
    const { signal } = controller;
    timer = setTimeout(async () => {
      const params = new URLSearchParams({ q: query, projectId, limit: prefix ? 40 : 10 });
      if (prefix) params.set("kinds", kinds[prefix]);
      const search = () => request("/api/search?" + params, "GET", undefined, false, signal);
      try {
        const data = await search();
        if (signal.aborted || projectId !== activeProject()?.id) return;
        const headings = { files: "Files", threads: "Chats", messages: "Messages", commands: "Commands", settings: "Settings", integrations: "Integrations" };
        for (const group of data.groups) {
          const heading = prefix === "/" ? "Skills and commands" : headings[group.kind];
          if (!heading || group.error || (group.kind === "messages" && query.length < 3)) continue;
          let items = group.items.map(item => paletteHit(group.kind, item, commands)).filter(Boolean);
          if (prefix === "/" && group.kind === "integrations") items = items.filter(item => item.view === "skills");
          // The file index matches whole terms. For abbreviations, ask for a
          // bounded set of candidates, then require the letters in order.
          if (prefix === "@" && !items.length && query.length > 1 && !/[\s/\\]/.test(query)) {
            params.set("q", [...new Set(query)].slice(0, 8).join(" "));
            const broad = await search();
            if (signal.aborted || projectId !== activeProject()?.id) return;
            const files = broad.groups.find(entry => entry.kind === "files")?.items ?? [];
            items = rankedMatches(files.map(item => paletteHit("files", item, commands)).filter(Boolean),
              query, item => [item.label, item.id.slice(5)]);
          }
          const existing = groups.find(([name]) => name === heading);
          if (existing) existing[1].push(...items);
          else groups.push([heading, items]);
        }
        const partial = data.groups.some(group => group.error);
        results.ariaBusy = "false";
        render(groups, query, partial ? "Some sources unavailable" : data.truncated ? "More results available · Refine your search" : "", true);
      } catch {
        if (signal.aborted) return;
        if (prefix === "@") groups.push(["Files", [{ id: "action:quick", label: "Find a file with Quick Open",
          symbol: "file", run: () => $("quick-open").click() }]]);
        results.ariaBusy = "false";
        render(groups, query, "Project search unavailable · Showing local matches", true);
      }
    }, 120);
  }
  function setQuery(value) {
    input.value = value;
    input.focus();
    update();
  }
  input.oninput = update;
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    const next = { ArrowDown: selected + 1, ArrowUp: selected - 1 }[event.key];
    if (next !== undefined) { event.preventDefault(); select(next); }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) choose(options[selected]?.item, event.ctrlKey || event.metaKey);
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" &&
        input.selectionStart === input.selectionEnd && options[selected]) {
      event.preventDefault();
      void copyLink(options[selected].item);
    }
  };
  dialog.onkeydown = event => {
    // Focus stays here until the next frame after closing; those keys belong to the page.
    if (!dialog.open || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (event.repeat) return;
      if (input.value) setQuery("");
      else dialog.close();
    }
    if (matchesKey(event, "quickOpen") || matchesKey(event, "search")) {
      event.preventDefault();
      event.stopPropagation();
      setQuery(matchesKey(event, "quickOpen") ? "@" : "");
    }
  };
  dialog.oncancel = event => {
    if (input.value) { event.preventDefault(); setQuery(""); }
  };
  dialog.onclose = () => { if (!dialog.open) { cancel(); results.ariaBusy = "false"; } };
  for (const mode of modes) mode.onclick = () => {
    const value = input.value.slice(modes.some(item => input.value.startsWith(item.dataset.prefix)) ? 1 : 0);
    setQuery((mode.ariaPressed === "true" ? "" : mode.dataset.prefix) + value);
  };
  $("command-close").onclick = () => dialog.close();
  refreshCommandPalette = () => { if (dialog.open && input.value === "") update(); };
  function open(prefix) {
    workbench.exitBrowserFullscreen();
    hideSessionPreview();
    const fromSidebar = document.activeElement === $("search") || document.activeElement === $("command-open");
    workbench.activity.dismissOverlay();
    dialog.showModal();
    context();
    setQuery(prefix ?? (fromSidebar && $("search").value ? "#" + $("search").value : ""));
  }
  $("command-open").onclick = () => open();
  $("command-open").setAttribute("aria-keyshortcuts", ariaShortcut("search"));
  return open;
}

function matchingMentionPlugins(query) {
  const plugins = (state.boot?.plugins ?? [])
    .filter(plugin => plugin.kind === "penguin" && plugin.enabled && !plugin.error)
    .sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name));
  return rankedMatches(plugins, query, plugin => [plugin.id, plugin.name, plugin.displayName, plugin.description])
    .map(plugin => ({ kind: "plugin", id: plugin.id, label: plugin.displayName || plugin.name,
      description: plugin.description, iconUrl: plugin.iconUrl,
      detail: pluginContents(plugin), menu: !!pluginSkills(plugin).choices.length }));
}

const pluginContents = plugin => [[plugin.skills, "skill"], [plugin.agents, "agent"], [plugin.mcpServers, "MCP server"]]
  .filter(([items]) => items?.length).map(([items, noun]) => items.length + " " + noun + (items.length === 1 ? "" : "s")).join(" · ");

// The server runs a plugin's primary skill for a leading `@plugin`. Every other
// skill has its own `/plugin:skill` command. One skill leaves nothing to choose.
function pluginSkills(plugin) {
  const commands = state.commands.filter(item => item.kind === "skill" && item.pluginId === plugin.id);
  const primary = commands.find(item => item.name === `${plugin.id}:${plugin.id}`)
    ?? commands.find(item => item.name === plugin.id) ?? (commands.length === 1 ? commands[0] : undefined);
  const seen = new Set([primary?.skillId]);
  const choices = commands.filter(item => !seen.has(item.skillId) && seen.add(item.skillId));
  return { primary, choices };
}

function pluginSkillLabel(plugin, command) {
  const id = command.skillId.split(":").at(-1);
  if (command.label && command.label !== id && command.label !== command.skillId) return command.label;
  return id.replace(plugin.id + "-", "").split("-").map(word => word[0]?.toUpperCase() + word.slice(1)).join(" ");
}

// `@plugin/` in the draft opens that plugin's skills, and text after it filters
// them. Without a match it stays an ordinary search, so `@folder/file` still works.
function pluginMenu(query) {
  const [, id, filter] = /^([a-z0-9][a-z0-9-]*)\/(.*)$/i.exec(query) ?? [];
  const plugin = id && (state.boot?.plugins ?? []).find(item =>
    item.kind === "penguin" && item.enabled && !item.error && item.id === id.toLowerCase());
  if (!plugin) return;
  const { primary, choices } = pluginSkills(plugin);
  if (!choices.length) return;
  const items = rankedMatches([
    { kind: "plugin", id: plugin.id, label: "Automatic selection", automatic: true,
      description: primary ? primary.description || `Runs /${primary.name}` : "The model chooses from this plugin’s skills." },
    ...choices.map(command => ({ kind: "workflow", id: command.skillId, command, label: pluginSkillLabel(plugin, command),
      description: command.description })),
  ], filter, item => [item.label, item.command?.name]);
  return items.length ? { plugin, items } : undefined;
}

function mentionKey(item) {
  return item ? `${item.kind}:${item.kind === "file" ? item.path : item.id}` : null;
}

function renderMentionPalette(plugins, files, chats, note, preferred) {
  const palette = $("mention-palette");
  const prevKey = preferred ?? mentionKey(mentions.rows[mentions.active]);
  mentions.rows = [...plugins, ...files, ...chats];
  const preservedIndex = prevKey ? mentions.rows.findIndex((item) => mentionKey(item) === prevKey) : -1;
  mentions.active = preservedIndex >= 0 ? preservedIndex : 0;
  const nodes = [];
  let index = 0;
  const { menu } = mentions;
  if (menu) {
    const back = button("", () => openPluginMenu(), "palette-back");
    back.tabIndex = -1;
    back.ariaLabel = "Back to plugins";
    if (menu.iconUrl) prependPluginIcon(back, menu.iconUrl, "slash-icon");
    back.prepend(icon("left"));
    back.append(el("strong", menu.displayName || menu.name));
    nodes.push(back);
  }
  const appendGroup = (heading, items) => {
    if (!items.length) return;
    if (!menu) nodes.push(el("p", heading, "palette-group"));
    for (const item of items) {
      const rowIndex = index++;
      const row = button("", () => void selectMention(item),
        "slash-item mention-item" + (menu ? " mention-workflow" : item.kind === "plugin" ? " mention-plugin" : ""));
      row.id = `mention-option-${rowIndex}`;
      row.tabIndex = -1;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(rowIndex === mentions.active));
      if (menu) {
        row.append(el("strong", item.label));
        if (item.automatic) row.append(el("small", "Default", "slash-kind"));
        if (item.description) row.append(el("span", item.description, "slash-desc"));
        row.title = item.description ?? "";
      } else if (item.kind === "plugin") {
        if (item.iconUrl) prependPluginIcon(row, item.iconUrl, "slash-icon");
        else row.prepend(icon("plugin"));
        row.append(el("span", item.label), el("code", `@${item.id}`, "slash-name"), el("small", item.detail));
        if (item.menu) {
          row.append(icon("right"));
          row.ariaLabel = `${item.label}, ${item.detail}. Choose a skill`;
        }
      } else {
        row.append(el("small", item.kind === "file" ? "File" : "Chat excerpt"), el("span", item.label));
      }
      nodes.push(row);
    }
  };
  appendGroup("Plugins", plugins);
  appendGroup("Files", files);
  appendGroup("Chats", chats);
  if (note) nodes.push(el("p", note, "slash-note"));
  if (menu) nodes.push(el("p", "Type to filter · Enter selects · ← or Esc goes back", "slash-note slash-foot"));
  palette.replaceChildren(...nodes);
  if (mentions.rows.length) promptEditor().setAttribute("aria-activedescendant", `mention-option-${mentions.active}`);
  else promptEditor().removeAttribute("aria-activedescendant");
  palette.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

function updateMentions(explicitSearch = false) {
  const range = mentionRange();
  const projectId = state.session?.projectId ?? activeProject()?.id;
  const features = runtimeInfo()?.features;
  const sameMention = Boolean(range && mentions.range?.start === range.start);
  const previous = sameMention ? mentions.preferred ?? mentions.rows[mentions.active] : null;
  const workspaceSearch = explicitSearch || (sameMention && mentions.workspaceSearch);
  const previousFiles = sameMention ? mentions.rows.filter(item => item.kind === "file") : [];
  closeMentions();
  if ((!features?.localTools && !features?.commands) || !range || slash.open || state.picking) return;
  const query = range.query.toLowerCase();
  const menu = features?.commands ? pluginMenu(query) : undefined;
  const initialPlugins = menu?.items ?? (features?.commands ? matchingMentionPlugins(query) : []);
  // A bare @ during a run opens plugins only. The context menu explicitly
  // enables workspace search for this mention, including queued follow-ups.
  const searchFiles = Boolean(!menu && projectId && features?.localTools && (!state.busy || workspaceSearch));
  if (!searchFiles && !initialPlugins.length) return;
  const palette = $("mention-palette");
  const generation = ++mentions.generation;
  const session = state.session?.id;
  mentions.workspaceSearch = workspaceSearch;
  mentions.range = range;
  mentions.menu = menu?.plugin;
  mentions.active = 0;
  if (previous) mentions.rows = [previous];
  palette.hidden = false;
  if (!searchFiles) {
    renderMentionPalette(initialPlugins, [], [], initialPlugins.length ? null : "No matching active plugins.");
    return;
  }
  const localFiles = rankedMatches(previousFiles, query, item => [item.path, item.path.split("/").at(-1)]);
  renderMentionPalette(initialPlugins, localFiles, [], "Searching files and chats…");
  mentions.preferred = previous;
  mentions.timer = setTimeout(async () => {
    const params = new URLSearchParams({ projectId, q: range.query });
    if (session) params.set("session", session);
    const plugins = features?.commands ? matchingMentionPlugins(query) : [];
    const chats = rankedMatches(state.sessions.filter(item => item.id !== session), query, item => [item.title])
      .slice(0, 5).map((item) => ({ kind: "session", id: item.id, label: displayText(item.title || "Untitled chat") }));
    const { files, unavailable } = await request(`/api/mentions?${params}`).catch(() => ({ files: [], unavailable: true }));
    if (generation !== mentions.generation) return;
    const results = files.map(file => ({ kind: "file", path: file, label: file }));
    if (!unavailable) {
      for (const item of localFiles) if (!files.includes(item.path)) results.push(item);
    }
    const emptyNote = !plugins.length && !results.length && !chats.length
      ? (unavailable ? "Workspace search is unavailable." : "No matching plugins, files or conversations.")
      : null;
    const preferred = mentionKey(mentions.preferred);
    mentions.preferred = null;
    renderMentionPalette(plugins, results.slice(0, Math.max(12, files.length)), chats, emptyNote, preferred);
  }, 100);
}

// Navigation edits the mention itself, so typing, Backspace and a restored
// draft all lead to the same menu. Without a plugin it returns to the list.
function openPluginMenu(id) {
  if (!mentions.range || state.picking) return;
  try { replaceRange(mentions.range, id ? `@${id}/` : "@"); }
  catch (error) { notice(error.message, "warning"); }
}

async function selectMention(item) {
  if (item.menu) return openPluginMenu(item.id);
  const input = $("prompt");
  const range = mentions.range;
  const key = composerKey();
  const original = input.value;
  closeMentions();
  if (!range || state.picking) return;
  state.picking = true;
  syncControls();
  try {
    if (item.kind === "plugin") return addMention(range, `@${item.id}`);
    if (item.kind === "workflow") {
      // Commands only run at the start of a message.
      const { name, skillId, label } = item.command;
      replaceRange(range, "");
      return addMention({ start: 0, end: leadingCommand(input.value) }, "/" + name, undefined, undefined,
        { id: skillId, name: label, command: true });
    }
    const projectId = state.session?.projectId ?? activeProject()?.id;
    if (item.kind === "session") {
      const { messages } = await request("/api/mentions", "POST",
        { kind: "session", id: item.id, list: true, projectId, session: state.session?.id });
      if (key !== composerKey() || original !== input.value) return;
      const list = el("fieldset", undefined, "excerpt-choices");
      messages.forEach((entry, position) => {
        const label = el("label", undefined, "excerpt-choice");
        const radio = el("input");
        radio.type = "radio";
        radio.name = "message";
        radio.value = String(entry.index);
        radio.checked = position === 0;
        const copy = el("span");
        copy.append(el("strong", entry.role === "user" ? "You" : "Assistant"), el("small", entry.preview || "(no text)"));
        if (entry.reply) copy.append(el("small", entry.reply, "muted"));
        label.append(radio, copy);
        list.append(label);
      });
      modal(`Reference from ${item.label}`, "Insert excerpt", async (form) => {
        if (key !== composerKey() || original !== $("prompt").value) {
          throw new Error("The message changed. Reopen the reference picker.");
        }
        const { excerpt } = await request("/api/mentions", "POST", {
          kind: "session", id: item.id, messageIndex: Number(form.get("message")),
          projectId, session: state.session?.id,
        });
        if (key !== composerKey() || original !== input.value) throw new Error("The draft changed. Select the excerpt again.");
        addMention(range, `\n\n${excerpt}\n\n`, undefined, item.label);
        $("dialog").addEventListener("close", () => focusComposer(), { once: true });
      }, [list], "Choose the exchange to quote. Select the excerpt chip to edit its text.");
      return;
    }
    const { file } = await request("/api/mentions", "POST", { ...item, projectId, session: state.session?.id });
    if (key !== composerKey() || original !== input.value) return;
    addMention(range, `@${item.path}`, file);
  } catch (error) { notice(error.message); }
  finally {
    state.picking = false;
    syncControls();
  }
}

const leadingCommand = text => /^\s*(?:\/[\w:-]+|@[a-z0-9-]+(?=\s|$))\s*/i.exec(text)?.[0].length ?? 0;

const skillGroups = new Map([
  ["penguin", "Yours"], ["builtin", "Built-in"], ["plugin", "Plugin"],
  ["project", "This project"], ["config", "Configured"], ["other", "Discovered"],
]);
// Every plugin gets its own group. Discovered locations share one.
function skillGroup({ source }) {
  if (source.kind === "plugin") return "Plugin: " + source.label.replace(/^Plugin: /, "");
  return skillGroups.get(source.kind) ?? skillGroups.get("other");
}
const groupOrder = label => {
  const index = [...skillGroups.values()].indexOf(label.replace(/^Plugin: .*/, "Plugin"));
  return index < 0 ? skillGroups.size : index;
};
function skillStatus(skill) {
  const integration = integrationItemFor("skills", "skill:" + skill.id);
  if (integration) return statusChip(integration.status, integration.reason);
  const status = skill.state === "active" ? "active" : skill.state === "untrusted" ? "needs-trust"
    : { "missing-permission": "permission-required", "opt-in": "opt-in" }[skill.reason] ?? (skill.enabled ? "unavailable" : "off");
  return statusChip(status, skill.reason ?? (skill.state === "conflict" ? "conflict" : undefined));
}
const skillScope = project => "?projectId=" + encodeURIComponent(project);
const readSkill = (id, project) => request("/api/skills/" + encodeURIComponent(id) + skillScope(project));

function openSkillPicker(tab = "skills", preferred) {
  const picker = $("skill-picker");
  const search = $("skill-search");
  const list = $("skill-results");
  const project = state.session?.projectId ?? activeProject()?.id;
  const key = composerKey();
  const input = $("prompt");
  const plugins = state.boot.plugins.filter(plugin => plugin.kind === "penguin");
  let catalog, error, renders = 0;
  $("attachment-menu").open = false;
  closeSlash();
  closeMentions();
  if (!project || state.picking || codeComposer.open) return notice("Finish choosing context and select a project first.", "warning");

  function insert(text, skill, leading = false) {
    if (key !== composerKey() || state.picking) return picker.close();
    const start = leading ? 0 : input.selectionStart;
    const end = leading ? (/^\s*\/[\w:-]+\s*/.exec(input.value)?.[0].length ?? 0) : input.selectionEnd;
    try {
      addMention({ start, end }, text, undefined, undefined, skill);
      picker.close();
      focusComposer();
    } catch (error) { notice(error.message, "warning"); }
  }

  // The search field stays focused. It points at the selected row of this grid.
  function select(row) {
    const previous = list.querySelector("[data-selected]");
    if (previous) {
      delete previous.dataset.selected;
      previous.setAttribute("aria-selected", "false");
    }
    if (!row) return search.removeAttribute("aria-activedescendant");
    row.dataset.selected = "";
    row.setAttribute("aria-selected", "true");
    search.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }

  function result(group, item, chip, source) {
    const row = el("article", undefined, "picker-result");
    row.dataset.id = item.id;
    row.id = "picker-row-" + renders + "-" + list.querySelectorAll(".picker-result").length;
    row.setAttribute("role", "row");
    row.setAttribute("aria-selected", "false");
    const title = el("strong", item.displayName || item.name);
    prependPluginIcon(title, item.iconUrl, "slash-icon", tab === "skills" ? "skills" : "plugin");
    chip.classList.add("picker-status");
    const detail = el("div");
    detail.append(title, el("code", item.id), chip, el("small", source), el("p", item.description));
    const actions = el("div", undefined, "picker-actions");
    for (const cell of [detail, actions]) cell.setAttribute("role", "gridcell");
    row.append(detail, actions);
    group.append(row);
    return actions;
  }

  function section(label, items, add) {
    const group = el("section", undefined, "picker-group");
    group.setAttribute("role", "rowgroup");
    group.ariaLabel = label;
    const heading = el("h3", label + " · " + items.length, "palette-group");
    heading.ariaHidden = "true";
    group.append(heading);
    list.append(group);
    for (const item of items) add(group, item);
  }

  function skillRow(group, skill) {
    const command = state.commands.find(item => item.kind === "skill" && item.skillId === skill.id);
    const chip = skillStatus(skill);
    const actions = result(group, skill, chip, [skill.source.label, command ? "/" + command.name : "No slash command",
      skill.invocation === "explicit" ? "Slash command only" : "", skill.state === "active" ? "" : chip.title].filter(Boolean).join(" · "));
    const inspect = button("Inspect", async () => {
      inspect.disabled = true;
      try {
        const { skill: detail } = await readSkill(skill.id, project);
        if (!picker.open || !inspect.isConnected) return;
        modal(skill.name, "Done", () => {}, [el("p", detail.description), el("pre", detail.instructions, "skill-instructions")], skill.source.label);
        $("cancel").hidden = true;
      } catch (error) { actions.append(el("small", error.message)); }
      finally { inspect.disabled = false; }
    });
    const insertSkill = button("Insert", () => insert("/" + command.name, { id: skill.id, name: skill.name, command: true }, true));
    const attach = button("Attach", () => insert("[Skill: " + skill.id + "]",
      { id: skill.id, name: skill.name, revision: skill.revision }));
    const unavailable = skill.state !== "active" || !runtimeInfo()?.features.commands;
    insertSkill.disabled = unavailable || !command;
    attach.disabled = unavailable || skill.invocation === "explicit";
    insertSkill.title = insertSkill.disabled ? "No active slash command for this runtime" : "Insert /" + command.name;
    attach.title = attach.disabled ? "Requires an active, model-invocable skill" : "Include instructions in the next message";
    actions.append(inspect, insertSkill, attach);
  }

  function render() {
    picker.dataset.tab = tab;
    const isSkills = tab === "skills";
    for (const control of picker.querySelectorAll("[data-tab]")) control.setAttribute("aria-pressed", String(control.dataset.tab === tab));
    $("picker-manage").textContent = isSkills ? "Manage skills" : "Manage plugins";
    renders++;
    const kept = list.querySelector("[data-selected]")?.dataset.id ?? preferred;
    list.replaceChildren();
    select();
    const loading = isSkills && !catalog && !error;
    list.setAttribute("aria-busy", String(loading));
    $("skill-status").textContent = loading ? "Loading skills…" : "";
    if (isSkills && !catalog) {
      return list.append(error ? statePanel("error", "Could not load skills", error, "Retry", load)
        : statePanel("loading", "Loading skills…", "Fetching available skills for this project."));
    }
    const items = rankedMatches(isSkills ? catalog : plugins, search.value.trim().toLowerCase(),
      item => [item.id, item.name, item.displayName, item.description, item.source?.label, item.source?.kind, ...(item.tags ?? [])]);
    const query = search.value.trim();
    $("skill-status").textContent = items.length + " " + (items.length === 1 ? tab.slice(0, -1) : tab);
    if (!items.length) list.append(query ? statePanel("empty", "No match for “" + query + "”", "Try a name, ID, source or tag.", "Clear search", () => {
      search.value = "";
      render();
      search.focus();
    }) : statePanel("empty", "No " + tab + " yet", "Add one to use it in this chat.", $("picker-manage").textContent, $("picker-manage").onclick));
    if (isSkills) {
      const groups = new Map();
      for (const skill of items) {
        const label = skillGroup(skill);
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(skill);
      }
      for (const [label, skills] of [...groups].sort(([a], [b]) => groupOrder(a) - groupOrder(b))) section(label, skills, skillRow);
    } else if (items.length) section("Installed plugins", items, (group, plugin) => {
      const active = plugin.enabled && !plugin.error;
      const actions = result(group, plugin, statusChip(plugin.error ? "unavailable" : active ? "active" : "off"),
        [plugin.version && "Version " + plugin.version, pluginContents(plugin)].filter(Boolean).join(" · "));
      const mention = button("Mention", () => insert("@" + plugin.id));
      mention.disabled = !active || !runtimeInfo()?.features.commands;
      if (!mention.disabled && pluginSkills(plugin).choices.length) actions.append(button("Choose skill", () => {
        if (key !== composerKey() || state.picking) return picker.close();
        const { selectionStart: start, selectionEnd: end, value } = input;
        picker.close();
        try { replaceRange({ start, end }, (start && !/\s/.test(value[start - 1]) ? " @" : "@") + plugin.id + "/"); }
        catch (error) { notice(error.message, "warning"); }
      }));
      actions.append(mention, button("Details", () => { picker.close(); show("plugins"); viewInstalledPlugin(plugin.id); }));
    });
    const rows = [...list.querySelectorAll(".picker-result")];
    select(rows.find(row => row.dataset.id === kept) ?? rows[0]);
  }
  search.value = "";
  search.oninput = render;
  search.onkeydown = event => {
    if (event.isComposing || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    const rows = [...list.querySelectorAll(".picker-result")];
    const index = rows.findIndex(row => row.hasAttribute("data-selected"));
    if (index < 0) return;
    if (event.key === "Enter") {
      const buttons = rows[index].querySelectorAll(".picker-actions button");
      const primary = tab === "skills" && !event.ctrlKey && !event.metaKey && !buttons[1].disabled ? buttons[1] : buttons[0];
      return primary?.click();
    }
    const next = rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
    preferred = next.dataset.id;
    select(next);
  };
  for (const control of picker.querySelectorAll("[data-tab]")) control.onclick = () => {
    tab = control.dataset.tab;
    search.value = "";
    render();
    search.focus();
  };
  $("picker-close").onclick = () => picker.close();
  $("picker-manage").onclick = () => { picker.close(); show(tab); };
  function load() {
    error = undefined;
    render();
    request("/api/skills" + skillScope(project)).then(data => { catalog = data.skills; }, reason => { error = reason.message; })
      .finally(() => { if (picker.open && search.oninput === render && tab === "skills") render(); });
  }
  picker.onclose = () => { if (state.view === "chat") focusComposer(); };
  picker.showModal();
  search.focus();
  load();
}

$("attach-skill").onclick = () => openSkillPicker();
$("attach-plugin").onclick = () => openSkillPicker("plugins");

function closeSlash() {
  slash.open = false;
  slash.items = [];
  $("slash-palette").hidden = true;
  promptEditor().removeAttribute("aria-activedescendant");
}

function updateSlash() {
  const input = $("prompt");
  const caret = input.selectionStart ?? input.value.length;
  const match = /^\s*\/([a-z0-9-]{0,63}(?::[a-z0-9-]{0,63})?)$/i.exec(input.value.slice(0, caret));
  if (!match) {
    closeSlash();
    return;
  }
  const query = match[1].toLowerCase();
  const palette = $("slash-palette");
  const previous = slash.items[slash.active]?.name;
  slash.open = true;
  const filtered = rankedMatches(state.commands.filter(({ name, pluginId }) =>
    !pluginId && !name.includes(":") && (runtimeInfo()?.features.commands || (name === "continue" && state.session))),
    query, command => [command.name, command.label]);
  const skills = filtered.filter((item) => item.kind === "skill");
  const commands = filtered.filter((item) => item.kind !== "skill");
  const commandsFirst = query && filtered.length && filtered[0].kind !== "skill";
  slash.items = commandsFirst ? [...commands, ...skills] : [...skills, ...commands];
  slash.active = Math.max(0, slash.items.findIndex(item => item.name === previous));
  palette.replaceChildren();
  promptEditor().removeAttribute("aria-activedescendant");
  palette.hidden = false;
  if (!state.commands.length && state.commandsLoading) {
    palette.append(el("p", "Loading commands…", "slash-note"));
  } else if (!slash.items.length) {
    palette.append(el("p", "No matching skills or commands.", "slash-empty"));
    palette.append(el("p", "Prefix with // to send a leading slash as plain text.", "slash-note"));
  } else {
    let index = 0;
    const appendSlashGroup = (heading, items) => {
      if (!items.length) return;
      palette.append(el("p", heading, "palette-group"));
      for (const command of items) {
        const rowIndex = index++;
        const row = button("", () => completeSlash(command), "slash-item");
        row.id = `slash-option-${rowIndex}`;
        row.tabIndex = -1;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", rowIndex === slash.active ? "true" : "false");
        row.addEventListener("mousedown", (event) => event.preventDefault());
        const first = el("span", undefined, "slash-row1");
        const kind = command.pluginId ? "Plugin skill" : command.kind === "skill" ? "Skill" : "Built-in";
        prependPluginIcon(first, command.iconUrl, "slash-icon", command.pluginId ? "plugin" : "skills");
        first.append(el("code", `/${command.name}`, "slash-name"));
        if (command.argumentHint) first.append(el("span", command.argumentHint, "slash-hint"));
        first.append(
          el("span", kind, "slash-kind"),
          el("span", command.label, "slash-label"),
        );
        if (command.requiresSession && !state.session?.id) first.append(el("span", "needs a chat", "slash-req"));
        row.append(first);
        if (command.description) row.append(el("span", command.description, "slash-desc"));
        palette.append(row);
      }
    };
    if (commandsFirst) appendSlashGroup("Commands", commands);
    appendSlashGroup("Skills", skills);
    if (!commandsFirst) appendSlashGroup("Commands", commands);
    promptEditor().setAttribute("aria-activedescendant", "slash-option-" + slash.active);
    palette.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    palette.append(el("p", "Arrow keys to browse · Enter or Tab completes · Esc dismisses", "slash-note slash-foot"));
  }
}

function moveSlashActive(step) {
  if (!slash.items.length) return;
  const count = slash.items.length;
  slash.active = (slash.active + step + count) % count;
  promptEditor().setAttribute("aria-activedescendant", `slash-option-${slash.active}`);
  [...$("slash-palette").querySelectorAll(".slash-item")].forEach((row, index) => {
    row.setAttribute("aria-selected", index === slash.active ? "true" : "false");
    if (index === slash.active) row.scrollIntoView({ block: "nearest" });
  });
}

function completeSlash(command) {
  const input = $("prompt");
  const caret = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, caret).replace(/(^|\s)\/[a-z0-9-]{0,63}(?::[a-z0-9-]{0,63})?$/i, `$1/${command.name} `);
  const after = input.value.slice(caret);
  if (before.length + after.length > input.maxLength) return notice("This command would exceed the message limit.", "warning");
  input.value = before + after;
  input.setSelectionRange(before.length, before.length);
  closeSlash();
  syncDraft();
  updateCommandHint();
  focusComposer();
}

function updateCommandHint() {
  const hint = $("command-hint");
  const text = $("prompt").value;
  const match = /^\s*\/([a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?)(?=\s|$)/i.exec(text);
  const settled = !match || /\s/.test(text.trimStart().slice(1 + match[1].length));
  if (!match) {
    const pluginMatch = runtimeInfo()?.features.commands && /^\s*@([a-z0-9][a-z0-9-]{0,62})(?=\s|$)/i.exec(text);
    const pluginSettled = !pluginMatch || /\s/.test(text.trimStart().slice(1 + pluginMatch[1].length));
    const plugin = pluginMatch && (!mentions.range || pluginSettled)
      ? (state.boot?.plugins ?? []).find((item) => item.kind === "penguin" && item.enabled && !item.error && item.id === pluginMatch[1].toLowerCase())
      : undefined;
    if (!plugin) {
      hint.hidden = true;
      hint.replaceChildren();
      return;
    }
    const { primary } = pluginSkills(plugin);
    const chip = button("", () => openSkillPicker("plugins", plugin.id), "command-chip");
    prependPluginIcon(chip, plugin.iconUrl, "slash-icon");
    chip.append(el("code", `@${plugin.id}`), el("span", plugin.displayName || plugin.name, "chip-label"));
    hint.replaceChildren(chip);
    if (primary) hint.append(el("span", state.run && (state.steer || !canQueueAfterRun())
      ? `Runs /${primary.name} when a new turn starts` : `Runs /${primary.name}`, "hint-desc"));
    else if (plugin.description) hint.append(el("span", plugin.description, "hint-desc"));
    hint.hidden = false;
    return;
  }
  if ((!settled && slash.open) || (!runtimeInfo()?.features.commands && match[1] !== "continue")) {
    hint.hidden = true;
    hint.replaceChildren();
    return;
  }
  const name = match[1].toLowerCase();
  const command = state.commands.find((item) => item.name === name);
  const chip = command?.skillId ? button("", () => openSkillPicker("skills", command.skillId), "command-chip")
    : el("span", undefined, "command-chip");
  chip.append(el("code", `/${name}`));
  hint.replaceChildren(chip);
  hint.hidden = false;
  if (command) {
    const plugin = command.pluginId && (state.boot?.plugins ?? []).find(item => item.id === command.pluginId);
    prependPluginIcon(chip, command.iconUrl, "slash-icon", plugin ? "plugin" : "skills");
    chip.append(el("span", plugin ? (plugin.displayName || plugin.name) + " · " + pluginSkillLabel(plugin, command) : command.label, "chip-label"));
    if (command.description) hint.append(el("span", command.description, "hint-desc"));
    if (command.requiresSession && !state.session?.id) hint.append(el("span", "Needs an existing chat", "hint-warn"));
  } else {
    chip.classList.add("unknown");
    hint.append(el("span", "Unknown command. Prefix with // to send it as plain text.", "hint-warn"));
  }
}

function renderBranchOrigin() {
  const origin = $("branch-origin");
  const session = state.session;
  origin.hidden = !session?.parentSessionId;
  origin.replaceChildren();
  if (origin.hidden) return;
  const label = { fork: "Forked from", edit: "Edited from", regenerate: "Regenerated from" }[session.branchType];
  origin.append(el("span", label ?? "Branched from"));
  const parent = state.sessions.find(({ id }) => id === session.parentSessionId);
  if (parent) {
    const link = button(displayText(parent.title || "Untitled chat"), () => openSession(parent.id, session.branchFromEventIndex), "quiet-button");
    link.title = "Open the source message";
    link.disabled = state.busy;
    origin.append(link);
  } else {
    const detached = state.sessions.find(item => item.id === session.id)?.parentSessionDeleted;
    origin.append(el("span", detached ? "a deleted chat" : "a chat outside the current list"));
  }
  if (["edit", "regenerate"].includes(session.branchType) && ["user", "tool"].includes(session.messages?.at(-1)?.role)) {
    const resume = button("Generate reply", () => runChat("", true), "quiet-button");
    resume.id = "resume-branch";
    resume.hidden = state.busy;
    origin.append(resume);
  }
}

// Keep a bounded set of reading positions, never whole offscreen chat trees.
const readingPositions = new Map();
function renderChat() {
  const scroll = $("scroll");
  const oldId = currentView.sessionId;
  if (oldId && scroll.clientHeight) {
    readingPositions.delete(oldId);
    if (!followingChat(scroll)) {
      const top = scroll.getBoundingClientRect().top;
      const anchor = [...currentView.messages.querySelectorAll("[data-event-index]")]
        .find(node => node.getBoundingClientRect().bottom > top);
      readingPositions.set(oldId, { top: scroll.scrollTop, index: anchor?.dataset.eventIndex,
        offset: anchor && anchor.getBoundingClientRect().top - top });
      if (readingPositions.size > 100) readingPositions.delete(readingPositions.keys().next().value);
    }
  }
  mountConversation(state.session);
  syncControls();
  renderBranchOrigin();
  renderSessions();
  renderSources();
  renderModel();
  show("chat", { cancelRestore: false });
  const saved = readingPositions.get(state.session?.id);
  const anchor = saved?.index && responseNode(saved.index);
  scroll.scrollTop = anchor ? scroll.scrollTop + anchor.getBoundingClientRect().top -
    scroll.getBoundingClientRect().top - saved.offset : saved?.top ?? scroll.scrollHeight;
  syncJump();
}

function selectSession(session) {
  if (state.session?.id !== session.id) {
    state.permission = session.settings?.permissionPreset;
    state.permissionConfirmedFullAccess = false;
    const prompt = $("prompt");
    if (prompt.value) state.drafts.set(composerKey(), prompt.value);
    else state.drafts.delete(composerKey());
    prompt.value = state.drafts.get(session.id) ?? "";
    state.drafts.delete(session.id);
  }
  closeMentions();
  resetCodeComposer();
  state.session = session;
  if (pendingHandoff()) state.catalog = pendingHandoff().catalog;
  renderChat();
  void loadCommands();
  updateCommandHint();
  syncDraft();
}

function revealChatEvent(eventIndex, findQuery) {
  if (!Number.isInteger(eventIndex)) return;
  const message = responseNode(eventIndex);
  message?.focus({ preventScroll: true });
  message?.scrollIntoView({ block: "center" });
  if (findQuery) {
    message?.animate([{ backgroundColor: "var(--accent-surface)" }, { backgroundColor: "transparent" }], 1400);
    chatFind.open(findQuery, message);
  }
}

async function openSession(id, eventIndex, { expectedProjectId, fromRoute = false, isStale, findQuery } = {}) {
  if (id !== state.session?.id && !workbench.leaveEditor()) return null;
  if (!fromRoute) cancelRouteRestore();
  if (navigationLocked() || (currentView.running && id === state.session?.id)) {
    if (id === state.session?.id) {
      show("chat", { cancelRestore: !fromRoute });
      if (findQuery) revealChatEvent(eventIndex, findQuery);
    }
    return null;
  }
  const generation = ++state.tracking;
  const alreadyVisible = state.view === "chat";
  try {
    const session = runFor(id)?.session ?? await request(`/api/sessions/${id}`);
    if (generation !== state.tracking || isStale?.()) return null;
    if (expectedProjectId && session.projectId && session.projectId !== expectedProjectId) {
      notice("That chat belongs to another project.");
      return null;
    }
    if (!fromRoute) workbench.dismissOverlay({ navigate: false });
    selectSession(session);
    if (alreadyVisible) await threads.shown();
    if (generation !== state.tracking || isStale?.()) return null;
    revealChatEvent(eventIndex, findQuery);
    return session;
  } catch (error) { notice(error.message); return null; }
}

function messagePreview(item) {
  const author = item.role === "user" ? "You" : "Assistant";
  const text = item.content?.trim() || item.attachments?.map(file => file.name).join(", ") || "Attachment";
  return author + " · " + displayText(text).replace(/\s+/g, " ").slice(0, 90);
}

function revertMessage(sessionId, eventIndex) {
  const timeline = state.session.timeline ?? timelineFallback(state.session.events);
  const choices = timeline.filter(item => item.role === "user" && !item.background && item.actions?.includes("edit"))
    .map(item => [String(item.eventIndex), messagePreview(item)]);
  const fields = [field("Hide starting at", "eventIndex", String(eventIndex), { choices })];
  const draft = $("prompt").value;
  if (draft) fields.push(field("Replace my existing draft with the reverted prompt", "replace", false, { type: "checkbox" }));
  modal("Revert chat?", "Revert messages", async form => {
    if (state.busy || state.session?.id !== sessionId) throw new Error("Reopen the message in its chat.");
    const { prompt } = await threads.api("/api/threads/" + encodeURIComponent(sessionId) + "/revert", "POST",
      { eventIndex: Number(form.get("eventIndex")) });
    await openSession(sessionId);
    if (state.session?.id === sessionId && $("prompt").value === draft && (!draft || form.has("replace"))) {
      $("prompt").value = displayText(prompt);
      $("prompt").dispatchEvent(new Event("input"));
    }
    await refreshSessions();
  }, fields, "Hide this message and all later messages. Workspace files stay unchanged. Use /redo before sending another message to restore a turn.");
}

function editMessage(sessionId, eventIndex, content) {
  const article = responseNode(eventIndex);
  const existing = $("editing-message");
  if (existing) {
    existing.querySelector("textarea").focus();
    return;
  }
  const timeline = state.session.timeline ?? timelineFallback(state.session.events);
  const later = timeline.filter(item => item.eventIndex > eventIndex && ["user", "assistant"].includes(item.role)).length;
  const form = el("form", undefined, "inline-edit");
  form.id = "editing-message";
  const body = field("Edit message", "content", content, { multiline: true, rows: 5, required: true });
  const input = body.lastElementChild;
  input.maxLength = $("prompt").maxLength;
  const warning = later ? later + " later " + (later === 1 ? "message will" : "messages will") + " be replaced. Fork as a branch to keep them." : "";
  const actions = el("div", undefined, "row-actions");
  const error = el("small");
  error.role = "alert";
  const cancel = () => {
    form.remove();
    delete article.dataset.editing;
    syncDraft();
    article.querySelector('[data-message-action="edit"]').focus();
  };
  actions.append(button("Cancel", cancel));
  if (later) {
    const fork = button("Fork and send", null);
    fork.type = "submit";
    fork.value = "fork";
    actions.append(fork);
  }
  const send = button("Send edited message", null, "primary");
  send.type = "submit";
  actions.append(send);
  const description = el("small", [warning, "Sending starts a new model run."].filter(Boolean).join(" "));
  form.append(body, description, error, actions);
  form.onkeydown = event => {
    if (event.key === "Escape" && !input.disabled) { event.preventDefault(); cancel(); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim() || input.disabled) return;
    for (const control of form.elements) control.disabled = true;
    try {
      await saveEditedMessage(sessionId, eventIndex, input.value, event.submitter?.value === "fork", form);
    } catch (failure) {
      error.textContent = failure.message;
      if (form.dataset.branchId) {
        actions.querySelector('[value="fork"]')?.remove();
        description.textContent = "Branch created. Retrying will send the edit in that branch.";
        send.textContent = "Retry in branch";
      }
      for (const control of form.elements) control.disabled = false;
      input.focus();
    }
  };
  article.append(form);
  article.dataset.editing = "";
  syncDraft();
  input.focus();
}

async function saveEditedMessage(sessionId, eventIndex, content, fork, form) {
  if (state.busy || state.session?.id !== sessionId) throw new Error("Reopen the message in its conversation.");
  state.tracking++;
  state.busy = true;
  syncControls();
  $("run-status").textContent = "Saving edited message…";
  let updated;
  try {
    if (fork && !form.dataset.branchId) {
      // The thread fork is verbatim. The session fork would summarize the prefix.
      const { thread } = await threads.api("/api/threads/" + encodeURIComponent(sessionId) + "/fork", "POST", { eventIndex });
      form.dataset.branchId = thread.id;
    }
    if (form.dataset.branchId) {
      sessionId = form.dataset.branchId;
      const branch = await request("/api/sessions/" + sessionId);
      const last = branch.timeline.at(-1);
      if (last?.role !== "user") throw new Error("Open the new branch to edit this message.");
      eventIndex = last.eventIndex;
    }
    updated = await request("/api/sessions/" + sessionId + "/edit", "POST", { eventIndex, content });
    selectSession(updated);
    await refreshSessions().catch((error) => notice(error.message));
  } finally {
    $("run-status").textContent = "";
    state.busy = false;
    syncControls();
  }
  if (state.session?.id === updated.id) {
    if (updated.continueSession) void runChat("", true);
    else focusComposer();
  }
}

function worktreeBadge(node, tree) {
  node.hidden = !tree;
  if (!tree) return;
  node.classList.toggle("missing", Boolean(tree.missing));
  node.title = tree.missing ? "Worktree missing. Using the project folder instead of " + tree.path : tree.path;
  node.replaceChildren(icon("fork"), (tree.missing ? "Missing · " : "") + tree.branch);
}

function worktreeMessage(error) {
  switch (error.code) {
    case "not_trusted": return "Trust this project to create a worktree.";
    case "not_a_git_repository":
    case "not_git_repository": return "This project is not a Git repository.";
    case "worktree_limit": return "This project already has eight worktrees. Remove one before creating another.";
    case "worktree_failed": return "Git could not create the worktree. " + error.message;
    default: return error.message;
  }
}

async function prepareWorktree() {
  const projectId = activeProject()?.id;
  if (!projectId || navigationLocked()) return;
  const status = el("p", "Checking the project branch…", "muted");
  modal("New chat in worktree", "Create chat", async () => {
    if (activeProject()?.id !== projectId) throw new Error("The project changed. Start again.");
    await newChat(true, true);
  }, [status]);
  $("confirm").disabled = true;
  try {
    // The base always comes from the main checkout, even inside another worktree.
    const git = await sendRequest("/api/git/status?" + new URLSearchParams({ projectId }));
    if (!status.isConnected || !$("dialog").open) return;
    if (!git.repository) status.textContent = "This project is not a Git repository.";
    else if (!git.branch?.oid) status.textContent = "Make the first commit in this project before creating a worktree.";
    else {
      status.textContent = "Start from " + (git.branch.head || git.branch.oid.slice(0, 12)) +
        " in a separate folder. Uncommitted changes stay in the project folder.";
      $("confirm").disabled = false;
    }
  } catch (error) { status.textContent = worktreeMessage(error); }
}

async function refreshChatWorkspace(id) {
  if (state.session?.id === id) {
    const session = await request("/api/sessions/" + encodeURIComponent(id));
    if (state.session?.id === id) {
      state.session.worktree = session.worktree;
      state.session.workspaceFolder = session.workspaceFolder;
      syncControls();
    }
  }
  await refreshSessions();
}

function removeWorktree(item, dirtyMessage) {
  const force = dirtyMessage !== undefined;
  const { path, branch } = item.worktree;
  modal(force ? "Permanently delete worktree contents?" : "Remove worktree?",
    force ? "Discard changes and remove worktree" : "Remove worktree", async () => {
      try {
        await request("/api/sessions/" + encodeURIComponent(item.id) + "/worktree/remove", "POST", force ? { force: true } : {});
      } catch (error) {
        if (force || error.status !== 409 || error.code !== "worktree_dirty") throw error;
        if ($("dialog").open) removeWorktree(item, error.message);
        return false;
      }
      await refreshChatWorkspace(item.id).catch(error => notice(error.message));
    }, [el("code", path)], (force ? dirtyMessage + " " : "Delete this folder. ") + "The branch " + branch + " stays. This chat will use the project folder.");
  if (force) $("confirm").classList.add("thread-delete");
}

async function newChat(create = false, worktree = false) {
  if (!workbench.leaveEditor()) return;
  const projectId = activeProject()?.id;
  if (navigationLocked() || !projectId) return;
  workbench.dismissOverlay();
  cancelRouteRestore();
  if (create || currentView.running) {
    const generation = ++state.tracking;
    try {
      const session = await request("/api/sessions", "POST", { projectId, title: "New chat", ...(worktree ? { worktree } : {}) });
      if (generation !== state.tracking) return;
      selectSession({ ...session, title: "New chat", events: [], settings: {} });
      await refreshSessions();
      if (state.session?.id !== session.id) return;
    } catch (error) {
      if (worktree) throw new Error(worktreeMessage(error));
      notice(error.message);
      return;
    }
  } else resetChat();
  focusComposer();
}

function resetChat(previousKey = composerKey()) {
  if (!restoringRoute) cancelRouteRestore();
  const openingFreshChat = previousKey === composerKey() && !state.session?.id;
  if (openingFreshChat) {
    state.draftModel = null;
    clearChatDrafts(previousKey);
    effort.drafts.delete(previousKey);
    for (const { id } of state.runtimes) vendorDrafts.delete(id + ":" + previousKey + ":0");
  } else if ($("prompt").value) {
    state.drafts.set(previousKey, $("prompt").value);
  }
  state.tracking++;
  closeMentions();
  resetCodeComposer();
  state.session = null;
  state.permission = undefined;
  state.permissionConfirmedFullAccess = false;
  renderPermission();
  state.liveModel = null;
  $("prompt").value = state.drafts.get(composerKey()) ?? "";
  state.drafts.delete(composerKey());
  $("run-status").textContent = "";
  renderChat();
  closeSlash();
  void loadCommands();
  updateCommandHint();
  syncControls();
}

let dialogReturn;
$("dialog").addEventListener("close", () => {
  if ($("dialog").open || !dialogReturn) return;
  const { control, restore, view } = dialogReturn;
  dialogReturn = null;
  if (state.view !== view || document.activeElement !== document.body) return;
  if (control.isConnected) control.focus({ preventScroll: true });
  else restore();
});

function modal(title, action, submit, fields = [], description, closedBy = "closerequest") {
  if (!$("dialog").open) {
    const control = document.activeElement ?? document.body;
    const attr = ["data-session-id", "data-skill", "data-provider-id", "data-server", "data-event-index", "data-plugin"]
      .find(name => control.closest("[" + name + "]"));
    dialogReturn = { control, view: state.view, restore: attr ? rowFocus(document.body, attr) : () => {} };
  }
  const form = $("dialog-form");
  $("dialog").closedBy = closedBy;
  $("dialog-title").textContent = title;
  $("confirm").disabled = false;
  $("confirm").textContent = action;
  $("confirm").classList.remove("thread-delete");
  $("cancel").hidden = false;
  $("dialog-error").hidden = true;
  $("dialog-body").replaceChildren(...fields);
  if (description) $("dialog-body").prepend(el("p", description, "muted"));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if ($("confirm").disabled) return;
    $("confirm").disabled = true;
    $("dialog-error").hidden = true;
    $("dialog-x").disabled = $("cancel").disabled = true;
    try {
      if (await submit(new FormData(form), event.submitter) !== false) $("dialog").close();
    } catch (error) {
      // A dialog closed before the server refused must not hide the reason.
      if (!$("dialog").open) return notice(error.message);
      $("dialog-error").textContent = error.message;
      $("dialog-error").hidden = false;
    } finally {
      $("confirm").disabled = $("dialog-x").disabled = $("cancel").disabled = false;
    }
  };
  if ($("dialog").open) $("dialog-title").focus();
  else $("dialog").showModal();
}

function field(label, name, value = "", opts = {}) {
  const wrap = el("label", label);
  const control = el(opts.choices ? "select" : opts.multiline ? "textarea" : "input");
  if (opts.choices) control.replaceChildren(...opts.choices.map(([key, text], index) => {
    // The thread picker only supplies excerpts for recent messages.
    if (name === "eventIndex" && /^Event \d+/.test(text)) {
      text = text.replace(/^Event \d+ · /, "").replace(/^Event \d+$/, "Earlier message " + (index + 1));
    }
    return new Option(text, key);
  }));
  else if (opts.multiline) control.rows = opts.rows ?? 3;
  else control.type = opts.type ?? "text";
  control.name = name;
  if (opts.type === "checkbox") control.checked = Boolean(value);
  else control.value = value;
  control.required = opts.required ?? false;
  control.placeholder = opts.placeholder ?? "";
  control.autocomplete = "off";
  for (const attr of ["min", "max", "pattern", "title"]) {
    if (opts[attr] !== undefined) control.setAttribute(attr, opts[attr]);
  }
  wrap.append(control);
  return wrap;
}

function browsePath(input, choices) {
  const pick = window.penguinDesktop?.chooseSources;
  if (!pick) return [];
  const controls = el("div", undefined, "source-controls");
  for (const [kind, label] of choices) {
    controls.append(button(label, async () => {
      try {
        const [path] = await pick(kind, false, activeProject()?.workspace) ?? [];
        if (path && input.isConnected) {
          input.value = path;
          input.focus();
        }
      } catch (error) {
        $("dialog-error").textContent = error.message;
        $("dialog-error").hidden = false;
      }
    }));
  }
  return [controls];
}

async function changeProject(path, method, data, { fromRestore = false } = {}) {
  if (navigationLocked() || !state.boot?.native || !workbench.leaveEditor()) return;
  if (!fromRestore) {
    cancelRouteRestore();
    routeSaveHold = true;
  }
  state.tracking++;
  state.operation = true;
  syncControls();
  let changed = false;
  let result;
  try {
    if (path) result = await request(path, method, data);
    const previous = activeProject()?.id;
    const previousDraft = composerKey();
    await reloadBoot();
    if (activeProject()?.id !== previous) {
      changed = true;
      state.sessions = baseSessions = [];
      sessionsLoaded = false;
      sidebarMatches = null;
      $("search").value = "";
      for (const control of filterButtons) control.ariaPressed = "false";
      state.agents.clear();
      state.agentHistory = [];
      $("mcp-result").replaceChildren();
      $("memory-count").textContent = "";
      $("memory-directory").textContent = "";
      $("memory-files").replaceChildren();
      resetChat(previousDraft);
      await Promise.all([refreshSessions(), refreshMemory()]);
    }
  } catch (error) {
    if (!fromRestore) routeSaveHold = false;
    throw error;
  } finally {
    $("project-picker").open = false;
    state.operation = false;
    syncControls();
  }
  if (fromRestore) return;
  if (!changed) {
    routeSaveHold = false;
    updateRoute();
    return result;
  }
  const saved = state.boot?.viewState;
  if (saved?.view && saved.projectId === activeProject()?.id) {
    // restoreRoute holds saves synchronously before its first await.
    routeSaveHold = false;
    await restoreRoute(saved);
  } else {
    routeSaveHold = false;
    updateRoute();
  }
  return result;
}

function projectEditor(project) {
  const name = field("Project name", "name", project?.name, { required: true });
  name.lastElementChild.maxLength = 80;
  const fields = [name];
  if (!project) {
    const workspace = field("Working folder (optional)", "workspace", "", { placeholder: "Use the desktop working folder" });
    fields.push(workspace, ...browsePath(workspace.lastElementChild, [["folder", "Choose folder…"]]));
  }
  modal(project ? "Rename project" : "New project", project ? "Save name" : "Create project", (form) =>
    changeProject(project ? `/api/projects/${project.id}` : "/api/projects", project ? "PATCH" : "POST", Object.fromEntries(form)), fields);
}

function renderProjects(projects) {
  const restore = rowFocus($("projects"), "data-project");
  $("projects").replaceChildren(...projects.map((project) => {
    const item = button(project.name, async () => {
      try {
        if (!project.active) await changeProject("/api/projects/active", "PUT", { id: project.id });
      } catch (error) { notice(error.message); }
      finally {
        $("project-picker").open = false;
        $("workspace").focus();
      }
    }, "quiet-button project-option");
    if (project.workspace) {
      item.title = project.workspace;
      item.append(el("small", project.workspace));
    }
    item.dataset.project = project.id;
    item.append(el("small", "", "project-running"));
    if (project.active) item.setAttribute("aria-current", "true");
    return item;
  }));
  restore();
}

function composerKey() {
  return state.session?.id ?? `draft:${activeProject()?.id ?? ""}`;
}

// Context offsets refer to the plain prompt. A picked file occupies no text,
// while a mention carries its literal @ token through to the runtime.
const inlinePrompt = $("pending-attachments");
const chipTokens = new WeakMap();
let renderedPrompt = "";
let renderedKey;
const pendingContext = () => state.contextDrafts.get(composerKey()) ?? [];
// Files at a mention's leading edge must render before its text is consumed.
const byPosition = (a, b) => a.at - b.at || a.text.length - b.text.length;
function contextFiles(tokens) {
  return [...new Map(tokens.filter(t => t.file).map(t => [t.file.path, t.file])).values()];
}
const pendingAttachments = () => contextFiles(pendingContext());
const attachedSkills = context => context.filter(token => token.skill && !token.skill.command);
const promptEditor = () => inlinePrompt.hidden ? $("prompt") : inlinePrompt;
function snapshotPrompt() {
  return { text: $("prompt").value, context: pendingContext() };
}

// Only paths created by this window and never sent are eligible. A draft can
// move between the editor, history, a follow-up and a retry in the same turn.
const unsentPastes = new Set();
let discardScheduled = false;
function discardUnusedPastes() {
  if (!unsentPastes.size || discardScheduled) return;
  discardScheduled = true;
  queueMicrotask(() => {
    discardScheduled = false;
    const unused = new Set(unsentPastes);
    function keep(context) {
      for (const token of context ?? []) if (token.file) unused.delete(token.file.path);
    }
    for (const context of state.contextDrafts.values()) keep(context);
    for (const drafts of promptStashes.values()) for (const draft of drafts) keep(draft.context);
    keep(recall?.original.context);
    for (const card of guidanceCards.values()) keep(card.draft?.context);
    for (const view of runs.values()) keep(view.sentDraft?.context);
    for (const failure of failedSends.values()) {
      for (const file of failure.attachments) unused.delete(file.path);
    }
    for (const path of unused) {
      unsentPastes.delete(path);
      void request("/api/attachments/pasted-image/discard", "POST", { path }).catch(() => {
        // The cache also expires files if cleanup is unavailable.
      });
    }
  });
}

function clearChatDrafts(key) {
  state.drafts.delete(key);
  state.contextDrafts.delete(key);
  promptStashes.delete(key);
  if (recall?.key === key) clearRecall();
  for (const failure of failedSends.values()) if (failure.key === key) removeFailure(failure);
  followUps.clearSession(key);
  discardUnusedPastes();
}

function setContext(tokens, key = composerKey()) {
  const previous = state.contextDrafts.get(key);
  if (tokens.length) state.contextDrafts.set(key, tokens);
  else state.contextDrafts.delete(key);
  if (unsentPastes.size && previous && previous !== tokens &&
      previous.some(t => t.file && unsentPastes.has(t.file.path) && !tokens.some(next => next.file === t.file))) {
    discardUnusedPastes();
  }
}

function restorePrompt({ text, context = [] }, focus = true) {
  $("prompt").value = text;
  setContext(context);
  closeMentions();
  closeSlash();
  renderAttachmentDraft();
  updateSlash();
  updateMentions();
  updateCommandHint();
  if (focus) focusComposer();
}

function editContext(tokens) {
  setContext(tokens);
  renderAttachmentDraft(false);
  $("prompt").dispatchEvent(new Event("input"));
  if (!codeComposer.open) focusComposer();
}

function focusComposer(options) {
  const input = $("prompt");
  const editor = promptEditor();
  editor.focus(options);
  if (editor !== inlinePrompt || document.activeElement !== inlinePrompt) return;
  const selection = getSelection();
  let at = input.selectionEnd;
  for (const node of editor.childNodes) {
    const token = chipTokens.get(node);
    const length = token ? token.text.length : node.textContent.length;
    if (at < length) {
      if (token) selection.collapse(editor, [...editor.childNodes].indexOf(node));
      else selection.collapse(node, at);
      return;
    }
    at -= length;
  }
  selection.collapse(editor, editor.childNodes.length);
}

function renderAttachmentDraft(refresh = true) {
  const input = $("prompt");
  const focused = document.activeElement === promptEditor();
  const tokens = pendingContext();
  renderedKey = composerKey();
  renderedPrompt = input.value;
  inlinePrompt.replaceChildren();
  inlinePrompt.hidden = !tokens.length;
  input.hidden = !!tokens.length;
  if (tokens.length) {
    const context = { projectId: state.session?.projectId ?? activeProject()?.id, session: state.session?.id };
    let start = 0;
    for (const token of tokens) {
      inlinePrompt.append(input.value.slice(start, token.at));
      const source = token.skill ? { name: token.skill.command ? token.text : token.skill.name, kind: "skill" }
        : token.file ?? (token.excerpt ? { name: token.excerpt, kind: "session" } : { name: token.text, kind: "plugin" });
      const chip = attachmentItem(source, context, () => {
        if (state.picking) return;
        const current = chipTokens.get(chip);
        const remaining = pendingContext().filter(t => t !== current).map(t => t.at > current.at
          ? { ...t, at: t.at - current.text.length } : t);
        input.setRangeText("", current.at, current.at + current.text.length, "end");
        editContext(remaining);
        $("action-announcement").textContent = "Removed " + source.name;
      });
      if (token.skill || source.kind === "plugin") {
        const reopen = button(source.name, () => openSkillPicker(token.skill ? "skills" : "plugins",
          token.skill?.id ?? token.text.slice(1)), "quiet-button attachment-name");
        reopen.title = "Browse " + source.kind + "s";
        chip.querySelector(".attachment-name").replaceWith(reopen);
      }
      if (token.excerpt) {
        const expand = button(source.name, () => {
          const current = chipTokens.get(chip);
          input.setSelectionRange(current.at, current.at);
          editContext(pendingContext().filter(t => t !== current));
        }, "quiet-button attachment-name");
        expand.ariaLabel = "Edit excerpt from " + source.name;
        chip.title = expand.ariaLabel;
        chip.querySelector(".attachment-name").replaceWith(expand);
      }
      chip.contentEditable = "false";
      chip.dataset.kind = source.kind;
      chipTokens.set(chip, token);
      inlinePrompt.append(chip);
      start = token.at + token.text.length;
    }
    inlinePrompt.append(input.value.slice(start));
  }
  if (focused) focusComposer({ preventScroll: true });
  if (refresh) syncDraft();
}

// Keep the textarea API for slash commands, quotes and other programmatic
// edits. Rebase intact chips around the changed range, dropping replaced mentions.
function syncPromptContext() {
  const value = $("prompt").value;
  if (renderedKey !== composerKey()) return renderAttachmentDraft(false);
  if (renderedPrompt === value && inlinePrompt.hidden === (pendingContext().length === 0)) return;
  if (!pendingContext().length && inlinePrompt.hidden) { renderedPrompt = value; return; }
  let left = 0, right = 0;
  while (left < value.length && renderedPrompt[left] === value[left]) left++;
  while (right < Math.min(value.length, renderedPrompt.length) - left &&
    renderedPrompt.at(-1 - right) === value.at(-1 - right)) right++;
  const delta = value.length - renderedPrompt.length;
  const tokens = [];
  for (const token of pendingContext()) {
    if (token.at + token.text.length <= left) tokens.push(token);
    else if (token.at >= renderedPrompt.length - right) tokens.push({ ...token, at: token.at + delta });
    else if (!token.text) tokens.push({ ...token, at: left });
  }
  setContext(tokens);
  renderAttachmentDraft(false);
}

const inlineBlocks = new Set(["DIV", "P", "LI", "OL", "UL", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);
// Read only text and chips minted by this renderer, never pasted markup.
function readInlinePrompt(edit) {
  const selection = getSelection();
  const input = $("prompt");
  const tokens = [];
  let text = "", anchor, focus;
  function point(node, offset) {
    if (selection.anchorNode === node && selection.anchorOffset === offset) anchor = text.length;
    if (selection.focusNode === node && selection.focusOffset === offset) focus = text.length;
  }
  function visit(node) {
    const token = chipTokens.get(node);
    if (token) {
      const current = { ...token, at: text.length };
      tokens.push(current);
      text += token.text;
      if (edit) chipTokens.set(node, current);
    } else if (node.nodeType === Node.TEXT_NODE) {
      if (selection.anchorNode === node) anchor = text.length + selection.anchorOffset;
      if (selection.focusNode === node) focus = text.length + selection.focusOffset;
      text += node.data;
    } else if (node.nodeName === "BR") {
      if (node.nextSibling) text += "\n";
    } else {
      // Enter and IME edits can create sibling blocks. An empty block with
      // a placeholder BR still represents a line, unlike an empty text node.
      let previous;
      point(node, 0);
      node.childNodes.forEach((child, i) => {
        if (child.nodeType === Node.TEXT_NODE && !child.data) {
          point(child, 0);
        } else {
          if (previous && (inlineBlocks.has(previous.nodeName) || inlineBlocks.has(child.nodeName))) text += "\n";
          visit(child);
          previous = child;
        }
        point(node, i + 1);
      });
    }
  }
  visit(inlinePrompt);
  if (edit) {
    if (text.length > input.maxLength) {
      renderAttachmentDraft();
      return notice("Message too long. Use up to 48000 characters.", "warning");
    }
    renderedPrompt = input.value = text;
    const removed = pendingContext().length - tokens.length;
    if (removed > 0) $("action-announcement").textContent = removed === 1 ? "Context item removed" : removed + " context items removed";
    setContext(tokens);
  }
  if (anchor !== undefined && focus !== undefined) {
    const start = Math.min(anchor, focus), end = Math.max(anchor, focus);
    if (input.selectionStart !== start || input.selectionEnd !== end) input.setSelectionRange(start, end);
  }
  if (edit) {
    if (!tokens.length) renderAttachmentDraft(false);
    input.dispatchEvent(new Event("input"));
  }
}

inlinePrompt.oninput = () => readInlinePrompt(true);
document.addEventListener("selectionchange", () => {
  if (document.activeElement === inlinePrompt) readInlinePrompt(false);
});

// Replace draft text and move the context chips behind it along.
function replaceRange(range, text, token) {
  const input = $("prompt");
  const delta = text.length - (range.end - range.start);
  if (input.value.length + delta > input.maxLength) throw new Error("This mention would exceed the message limit.");
  const tokens = pendingContext().filter(t => !t.text || t.at >= range.end || t.at + t.text.length <= range.start)
    .map(t => t.at >= range.end ? { ...t, at: t.at + delta } : t);
  if (token) tokens.push({ at: range.start, ...token });
  input.setRangeText(text, range.start, range.end, "end");
  editContext(tokens.sort(byPosition));
}

// Dictated text goes to the caret, or to the end of a draft that is not open
// any more. It never replaces text and never sends.
function insertDictation(text, key) {
  const here = key === composerKey();
  const input = $("prompt");
  const draft = here ? input.value : state.drafts.get(key) ?? "";
  const at = here ? input.selectionEnd : draft.length;
  const spaced = (/\S$/.test(draft.slice(0, at)) ? " " : "") + text + (/^\S/.test(draft.slice(at)) ? " " : "");
  if (draft.length + spaced.length > input.maxLength) throw new Error("The transcript does not fit into this message.");
  if (here) replaceRange({ start: at, end: at }, spaced);
  else {
    state.drafts.set(key, draft + spaced);
    notice("The dictated text is in the draft of the chat where you started.", "info");
  }
}

function addMention(range, text, file, excerpt, skill) {
  const files = pendingAttachments();
  const duplicate = file && files.some(item => item.path === file.path);
  if (file && !duplicate && files.length >= 16) throw new Error(attachmentLimit);
  replaceRange(range, excerpt ? text : text + " ", duplicate ? undefined : { text, file, excerpt, skill });
}

function previewAttachment(file, context) {
  return request("/api/attachments/preview", "POST", { path: file.path, ...context }, true);
}

function showBlobImage(image, blob) {
  const url = URL.createObjectURL(blob);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    URL.revokeObjectURL(url);
  };
  // Fallback release in case an image is detached before load/error fires.
  const timer = setTimeout(release, 30_000);
  image.addEventListener("load", release, { once: true });
  image.addEventListener("error", release, { once: true });
  image.src = url;
}

function attachmentItem(file, context, remove) {
  const row = el(remove ? "span" : "li", undefined, "attachment-chip");
  const isArchive = /\.(?:zip|tar|gz|bz2|xz|7z|rar)$/i.test(file.name);
  const graphic = el("span", undefined, "attachment-graphic");
  const kindIcon = { skill: "skills", plugin: "plugin", folder: "folder", session: "chat" }[file.kind];
  graphic.append(icon(kindIcon ?? (isArchive ? "archive" : "file")));
  const label = el("span", file.name + (file.missing ? " · Missing" : ""), "attachment-name");
  row.title = file.missing ? "File not found. Remove it or attach it again." : file.name;
  if (file.missing) row.dataset.missing = "";
  row.append(graphic, label);
  if (remove) {
    const control = button("", remove, "quiet-button attachment-remove");
    control.setAttribute("aria-label", `Remove ${file.name}`);
    control.append(icon("close"));
    row.append(control);
  }
  if (file.kind === "file") {
    void previewAttachment(file, context).then(async (response) => {
      if (response.status === 204 || !row.isConnected) return;
      const blob = await response.blob();
      if (!row.isConnected) return;
      const image = el("img");
      image.alt = "";
      const thumbnail = button("", () => {
        const full = el("img", undefined, "attachment-full");
        full.alt = file.name;
        showBlobImage(full, blob);
        modal(file.name, "Done", () => {}, [full]);
        $("cancel").hidden = true;
      }, "attachment-thumbnail");
      thumbnail.setAttribute("aria-label", `Preview ${file.name}`);
      thumbnail.append(image);
      image.addEventListener("load", () => graphic.replaceChildren(thumbnail), { once: true });
      showBlobImage(image, blob);
    }).catch(() => { /* Keep the file chip when the local preview is unavailable. */ });
  }
  return row;
}

const attachmentLimit = "Attach up to 16 files or folders per message.";

async function addAttachments(read) {
  $("attachment-menu").open = false;
  if (state.picking || !activeProject()) return notice("Choose a project and finish the current selection first.", "warning");
  closeSlash();
  closeMentions();
  const key = composerKey();
  const existing = pendingAttachments();
  const input = $("prompt");
  const original = input.value;
  const at = input.selectionEnd;
  const created = [];
  function checkDraft() {
    if (composerKey() !== key || input.value !== original || !sameAttachments(existing, pendingAttachments())) {
      throw new Error("Draft changed. Add the attachments again.");
    }
  }
  state.picking = true;
  syncControls();
  try {
    const sources = await read({ existing, created, checkDraft });
    checkDraft();
    if (!sources.length) return;
    const picked = [...new Map(sources.map(file => [file.path, file])).values()]
      .filter(file => !existing.some(old => old.path === file.path));
    if (existing.length + picked.length > 16) throw new Error(attachmentLimit);
    if (!picked.length) throw new Error("Already attached.");
    const { attachments } = await request("/api/attachments", "POST", { attachments: [...existing, ...picked] });
    checkDraft();
    const added = attachments.filter(file => !existing.some(old => old.path === file.path));
    if (!added.length) throw new Error("Already attached.");
    clearRecall();
    setContext([...pendingContext(), ...added.map(file => ({ at, file, text: "" }))].sort(byPosition));
    renderAttachmentDraft();
    const name = added.length === 1 ? added[0].name : added.length + " items";
    notice(`Attached ${name} · ${attachments.length}/16`, "success");
  } catch (error) { notice(error.message); }
  finally {
    for (const file of created) unsentPastes.add(file.path);
    if (created.length) discardUnusedPastes();
    state.picking = false;
    syncControls();
    if (composerKey() === key) focusComposer();
  }
}

function pickAttachments(kind) {
  const choose = window.penguinDesktop?.chooseSources;
  if (!choose) return;
  return addAttachments(async () => (await choose(kind, true, activeProject().workspace) ?? []).map(path => ({ kind, path })));
}

async function clipboardImage({ existing, created }) {
  if (existing.length >= 16) throw new Error(attachmentLimit);
  const result = await window.penguinDesktop?.readClipboardImage?.();
  if (!result?.attachment) throw new Error(result?.error || "No image available. Paste an image directly into the message.");
  created.push(result.attachment);
  return [result.attachment];
}

async function transferredSources(files, { existing, created, checkDraft }) {
  const paths = new Set(existing.map(file => file.path));
  const items = [];
  for (const file of files) {
    checkDraft();
    const desktop = window.penguinDesktop;
    const path = desktop?.getPathForFile?.(file) ?? desktop?.getPathsForFiles?.([file])?.[0];
    if (path && paths.has(path)) continue;
    if (existing.length + items.length >= 16) throw new Error(attachmentLimit);
    if (path) {
      paths.add(path);
      items.push({ path });
      continue;
    }
    if (!file.type.startsWith("image/")) throw new Error("Use the desktop app to attach local files and folders.");
    if (file.size > 10 * 1024 * 1024) throw new Error("Paste an image up to 10 MiB.");
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read the image."));
      reader.readAsDataURL(file);
    });
    checkDraft();
    const { attachment } = await request("/api/attachments/pasted-image", "POST", { dataUrl });
    created.push(attachment);
    items.push(attachment);
  }
  if (!items.length && files.length) throw new Error("Already attached.");
  return items;
}

const composer = $("composer");
composer.addEventListener("dragover", event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  const count = event.dataTransfer.items?.length;
  composer.dataset.drop = state.picking || !activeProject() ? "Choose a project and finish the current selection first"
    : (count ? "Drop to attach " + count + (count === 1 ? " item" : " items") : "Drop files or folders here") +
      " · " + pendingAttachments().length + "/16 attached";
  composer.classList.add("drag-over");
});
composer.addEventListener("dragleave", event => {
  if (!composer.contains(event.relatedTarget)) {
    composer.classList.remove("drag-over");
    delete composer.dataset.drop;
  }
});
composer.addEventListener("drop", event => {
  composer.classList.remove("drag-over");
  delete composer.dataset.drop;
  const files = Array.from(event.dataTransfer.files ?? []);
  if (!files.length && !event.dataTransfer.types?.includes("Files")) return;
  event.preventDefault();
  if (!files.length) return notice("Could not read the dropped files.", "warning");
  void addAttachments(selection => transferredSources(files, selection));
});

function multilineCode(text) {
  const lines = text.trim().split("\n");
  if (lines.length < 2) return false;
  const syntax = /^\s*(?:import |export |(?:async )?(?:def|function) |class |(?:const|let|var) |#include |#!|SELECT |CREATE TABLE |<\/?[a-z]+[ >]|[\[{]\s*$)|(?:[;{}]|=>)\s*$/i;
  const statement = /^\s*(?:[\w.]+\s*(?:\(|=(?!=))|(?:return|echo|print|from|git|npm|sudo)\s)/;
  return lines.some(line => syntax.test(line)) || lines.filter(line => statement.test(line)).length >= 2;
}

composer.addEventListener("paste", event => {
  if (![inlinePrompt, $("prompt")].includes(event.target) || !event.clipboardData) return;
  const files = Array.from(event.clipboardData.files ?? []);
  if (files.length) {
    event.preventDefault();
    const desktop = window.penguinDesktop;
    if (files.length === 1 && files[0].type.startsWith("image/") && desktop?.readClipboardImage && !desktop.getPathForFile?.(files[0])) {
      void addAttachments(clipboardImage);
    } else void addAttachments(selection => transferredSources(files, selection));
    return;
  }
  const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
  const input = $("prompt");
  if (!text && window.penguinDesktop?.readClipboardImage && Array.from(event.clipboardData.types ?? []).some(type => type.startsWith("image/"))) {
    event.preventDefault();
    void addAttachments(clipboardImage);
  } else if (!codeComposer.open && multilineCode(text) && !text.trim().startsWith("```")) {
    event.preventDefault();
    const lang = /^(?:import |export |const |let |function )/m.test(text) ? "javascript"
      : /^(?:def |from \S+ import )/m.test(text) ? "python"
      : /^(?:#!.*sh|npm |git )/m.test(text) ? "bash" : "";
    openCodeComposer({ initialCode: text, lang });
    $("action-announcement").textContent = "Pasted code · Review before inserting.";
  } else if (text.length + input.value.length - (input.selectionEnd - input.selectionStart) > input.maxLength) {
    event.preventDefault();
    notice("Paste would exceed the 48000 character message limit.", "warning");
  }
});

function sourceList(sources, empty, remove) {
  if (!sources.length) return el("p", empty, "empty-row");
  const list = el("ul", undefined, "source-list");
  for (const [index, source] of sources.entries()) {
    const row = el("li");
    const name = source.name || source.path.split("/").filter(Boolean).at(-1) || source.path;
    const label = el("div", undefined, "source-label");
    label.append(el("strong", name), el("small", source.path));
    row.append(label);
    if (source.kind) row.append(el("span", source.kind === "folder" ? "Folder" : "File", "source-kind"));
    if (remove) {
      const control = button("Remove", () => remove(index), "quiet-button");
      control.setAttribute("aria-label", `Remove ${name}`);
      row.append(control);
    }
    list.append(row);
  }
  return list;
}

function renderSources() {
  const project = activeProject();
  const attachments = state.session?.attachments ?? [];
  $("source-count").textContent = project?.sources.length || "";
  $("project-path").textContent = project?.workspace ?? (project ? "Runs use the desktop working folder." : "");
  $("project-sources").replaceChildren(sourceList(project?.sources ?? [], "No project sources added."));
  $("chat-attachments").replaceChildren(sourceList(attachments, state.session ? "No conversation sources added." : "Open a saved chat to edit its conversation sources."));
}

function sourceEditor(forProject) {
  const project = activeProject();
  if ((forProject ? settingsBusy() : state.busy) || !project) return;
  const session = state.session;
  if (!forProject && !session?.id) return;
  const selected = [...(forProject ? project.sources : session.attachments ?? [])];
  const list = el("div");
  const controls = el("div", undefined, "source-controls");
  const nativePicker = window.penguinDesktop?.chooseSources;
  const pathField = nativePicker ? null : field("Absolute paths, one per line", "paths", "", { multiline: true });
  const refresh = () => {
    list.replaceChildren(sourceList(selected, "No files or folders selected.", (index) => {
      selected.splice(index, 1);
      refresh();
      const remaining = list.querySelectorAll("button");
      (remaining[Math.min(index, remaining.length - 1)] ?? controls.firstElementChild).focus();
    }));
  };
  const addPaths = (paths, kind) => {
    for (const path of paths) {
      if (path && !selected.some((source) => source.path === path)) selected.push(kind ? { path, kind } : { path });
    }
    refresh();
  };
  if (nativePicker) {
    for (const [kind, label] of [["file", "Add files…"], ["folder", "Add folders…"]]) {
      controls.append(button(label, async () => {
        const errorBox = $("dialog-error");
        errorBox.hidden = true;
        const buttons = [...controls.querySelectorAll("button"), $("confirm")];
        for (const control of buttons) control.disabled = true;
        try { addPaths(await nativePicker(kind) ?? [], kind); }
        catch (error) {
          errorBox.textContent = error.message;
          errorBox.hidden = false;
        } finally {
          for (const control of buttons) control.disabled = false;
          if ($("dialog").open) buttons[kind === "file" ? 0 : 1].focus();
        }
      }));
    }
  } else {
    controls.append(button("Add paths", () => {
      addPaths(pathField.lastElementChild.value.split("\n").map((path) => path.trim()));
      pathField.lastElementChild.value = "";
      pathField.lastElementChild.focus();
    }));
  }
  refresh();
  const fields = pathField ? [pathField, controls, list] : [controls, list];
  modal(forProject ? "Project sources" : "Chat sources", "Save sources", async () => {
    if (activeProject()?.id !== project.id || (!forProject && state.session !== session)) {
      throw new Error("Reopen the source editor for the current conversation.");
    }
    if (pathField) addPaths(pathField.lastElementChild.value.split("\n").map((path) => path.trim()));
    if (forProject) {
      const { sources } = await request(`/api/projects/${project.id}/sources`, "PUT", { sources: selected });
      project.sources = sources;
    } else if (session?.id) {
      const { attachments } = await request(`/api/sessions/${session.id}/sources`, "PUT", { attachments: selected });
      session.attachments = attachments;
      const row = state.sessions.find(({ id }) => id === session.id);
      if (row) row.attachmentCount = attachments.length;
      renderSessions();
    }
    renderSources();
  }, fields, forProject ? "These files and folders are available to every chat in this project." :
    "These files and folders are available only in this chat.");
}

async function refreshMemory() {
  const id = activeProject()?.id;
  if (!id) return;
  const status = $("memory-status");
  status.textContent = "Reading project notes…";
  try {
    const { directory, files } = await request(`/api/memory?projectId=${encodeURIComponent(id)}`);
    if (activeProject()?.id !== id) return;
    $("memory-directory").textContent = directory + "/";
    $("memory-count").textContent = files.length || "";
    $("memory-open").setAttribute("aria-label", `Project memory (${files.length} ${files.length === 1 ? "note" : "notes"})`);
    $("memory-files").replaceChildren(...files.map((name) => {
      const row = el("li");
      row.append(button(name, () => readNote(id, name), "note-file"));
      return row;
    }));
    status.textContent = files.length ? "" : state.boot?.native
      ? "No project notes yet. Add a note to capture a decision or convention."
      : "No project notes yet. Add a Markdown file in the memory directory to get started.";
  } catch (error) {
    if (activeProject()?.id === id) status.textContent = error.message;
  }
}

async function readNote(id, name) {
  try {
    const note = await request(`/api/memory?${new URLSearchParams({ projectId: id, name })}`);
    if (activeProject()?.id !== id || state.view !== "memory" || $("dialog").open) return;
    const preview = markdown(note.content);
    if (!note.content.trim()) preview.append(el("p", "This note is empty.", "muted"));
    const fields = [el("code", $("memory-directory").textContent + name, "note-path"), preview];
    if (state.boot.native && !settingsBusy()) {
      fields.push(button("Edit Markdown", () => noteEditor(name, note)));
    }
    modal(name, "Done", () => {}, fields);
    $("cancel").hidden = true;
  } catch (error) { notice(error.message); }
}

function noteEditor(name, note) {
  const projectId = activeProject()?.id;
  const filename = field("Filename", "name", name, {
    required: true, placeholder: "architecture.md", pattern: "[a-z0-9][a-z0-9\\-]{0,62}\\.md",
    title: "Use lowercase letters, numbers and hyphens, followed by .md.",
  });
  filename.lastElementChild.readOnly = Boolean(name);
  const body = field("Markdown", "content", note?.content, { multiline: true, rows: 11 });
  body.lastElementChild.className = "note-editor";
  const fields = name ? [el("code", $("memory-directory").textContent + name, "note-path"), body] : [filename, body];
  modal(name ? `Edit ${name}` : "New project note", "Save note", async (form) => {
    await request("/api/memory", "PUT", {
      projectId, name: name ?? form.get("name"), content: form.get("content"), revision: note?.revision ?? null,
    });
    await refreshMemory();
    $("memory-status").textContent = "Note saved.";
  }, fields);
  (name ? body : filename).lastElementChild.focus();
}

function importNote() {
  const projectId = activeProject()?.id;
  const path = field("Markdown file", "path", "", { required: true });
  modal("Import Markdown", "Import note", async (form) => {
    const note = await request("/api/memory/import", "POST", { projectId, path: form.get("path").trim() });
    await refreshMemory();
    $("memory-status").textContent = `Imported ${note.name}.`;
  }, [path, ...browsePath(path.lastElementChild, [["file", "Choose Markdown file…"]])],
  "Penguin copies the Markdown into this project's memory.");
}

const renderAppearance = mountAppearance({ $, state, request,
  onState: (value, id = "appearance", retry) => settingsUi.setState(id, value, retry),
  ui: { el, button, icon, statePanel, modal, field, notice, copy: copyText, menu: (...args) => settingsUi.openPopover(...args),
    action: (...args) => settingsUi.action(...args), linkActions: id => settingsUi.linkActions(id) } });
let settingsAnchor;
function renderBackground(prefs = {}) {
  if (settingsUi.locked("background-settings")) return;
  const { keepRunning, startAtLogin } = $("background-settings").elements;
  keepRunning.checked = !!prefs.keepRunning;
  keepRunning.disabled = !prefs.trayAvailable;
  $("tray-hint").textContent = prefs.trayAvailable
    ? "Runs can continue after you close the window. Choose Quit from the tray to stop Code Penguin."
    : "Keeping Code Penguin open requires a system tray icon.";
  startAtLogin.checked = !!prefs.startAtLogin;
  startAtLogin.disabled = !prefs.startAtLoginAvailable;
  $("login-hint").hidden = !startAtLogin.disabled;
}
function selectSettings(section, anchor, options) {
  const target = settingsUi.resolve(section, anchor);
  settingsAnchor = target.anchor ? target : null;
  settingsUi.select(target.section, target.anchor, options);
}
async function copyText(value) {
  if (window.penguinDesktop?.copyCode) await window.penguinDesktop.copyCode(value);
  else await navigator.clipboard.writeText(value);
}
const settingsUi = mountSettings({ $, show, button, el, icon, notice, copy: copyText, navigate: selectSettings,
  onNavigate: (push, restoring) => {
    if (settingsAnchor?.section !== selectedSection()?.dataset.settings) settingsAnchor = null;
    if (["catalog", "models"].includes(selectedSection()?.dataset.settings)) catalogUi.open();
    if (selectedSection()?.dataset.settings === "voice") void dictation.refresh();
    // The tray can appear after the app started, for example at login.
    if (selectedSection()?.dataset.settings === "background") {
      void request("/api/bootstrap").then(data => renderBackground(data.background), () => {});
    }
    if (state.view !== "settings") return;
    if (!restoring) cancelRouteRestore();
    updateRoute(push);
  },
  native: () => Boolean(state.boot?.native),
  // Only the configuration file and the profile can be told apart for run defaults.
  origin: id => {
    const key = { "models.auto-continue": "autoContinue", "chat-input.enter-to-send": "enterToSend", "chat-input.during-run": "duringRunMode" }[id];
    const raw = key && state.boot?.preferences.defaults?.[key];
    return key && raw === undefined && state.boot && String(state.boot.defaults[key]) !== { autoContinue: "0", enterToSend: "true", duringRunMode: "queue" }[key]
      ? "config" : undefined;
  },
  resets: { palette: () => renderAppearance.resetPalette(), paletteChanged: () => renderAppearance.paletteChanged() },
  reveal(section, anchor) {
    if (section === "models") atelier.reveal(anchor);
    if (section === "interface") renderAppearance.themes.reveal(anchor);
    if (section === "catalog") catalogUi.reveal(anchor);
  },
  entities: settingsEntities,
  facts: settingsFacts,
});

const dictation = mountDictation({ $, el, button, icon, request, notice, focusComposer, settings: settingsUi,
  token: () => token, shortcut: { toString: () => shortcut("dictate") }, openSettings: () => { show("settings"); selectSettings("voice"); },
  inChat: () => state.view === "chat", draftKey: composerKey, insert: insertDictation,
  projectId: () => activeProject()?.id, projectName: () => displayText(activeProject()?.name ?? ""),
  // Only Code Penguin's own runtime offers its model for correcting the text.
  textModel: () => providerRuntime() && $("provider").value && $("model").value
    ? { provider: $("provider").value, model: $("model").value } : null,
});

// Searchable things that live on settings pages but are not settings themselves.
function settingsEntities() {
  if (!state.boot) return [];
  const integrations = integrationKinds.flatMap(({ key, label }) => (integrationGroupFor(key).items ?? []).map(item => ({
    title: item.name ?? item.id, section: label + " · " + (integrationStatusLabel(item.status) || item.status),
    terms: key + " integration", tags: [{ mcp: "mcp", skills: "skill", hooks: "hook", plugins: "plugin" }[key],
      ...(attentionStatuses.includes(item.status) ? ["needs-attention"] : [])],
    run: () => openIntegration(key, item.id),
  })));
  const trust = state.boot.trust && !state.boot.trust.trusted && activeProject()
    ? [{ title: "Review project trust", section: "Project & Trust", terms: "trust", tags: ["needs-attention", "project"], run: () => selectSettings("workspace", "trust") }] : [];
  return [...atelier.entities(), ...renderAppearance.themes.entities(id => selectSettings("interface", "themes." + id)),
    ...catalogUi.entities((kind, id) => kind === "model" ? selectSettings("models", "quick-setup") : selectSettings("catalog", id)), ...integrations, ...trust];
}

function settingsFacts() {
  if (!state.boot) return { summary: [], attention: [] };
  const { defaults: choice } = state.boot.preferences;
  const profile = profiles().find(({ id }) => id === choice?.provider);
  const model = profile && choice.model ? desktopModelName(profile, choice.model) : "";
  const { total, active, attention } = integrationSummary();
  const trust = state.boot.trust;
  const project = activeProject();
  const preset = permissionPresets.find(([id]) => id === defaultPermissionPreset())?.[1] ?? "Custom";
  return {
    summary: [
      { key: "models", symbol: model ? modelFamilyLogo(choice.model, model, "models") : "models", status: !profiles().length ? "attention" : null,
        title: "Default model", value: model || "Not set", note: profile?.label ?? "Add a provider to start" },
      { key: "security", symbol: "shield", title: "Permissions for new chats", value: preset },
      { key: "workspace", symbol: "workspace", status: project && trust ? trust.trusted ? "ready" : "attention" : null,
        title: "Project trust", value: !project ? "No project" : trust?.trusted ? "Trusted" : "Restricted", note: project ? displayText(project.name) : "" },
      { key: "integrations", symbol: "plugin", status: attention.length ? "attention" : active ? "ready" : null,
        title: "Integrations", value: attention.length ? "Needs attention" : active ? "Ready" : total ? "Off" : "Not configured" },
      { key: "interface", symbol: "interface", title: "Theme", value: { system: "System", light: "Light", dark: "Dark" }[state.boot.appearance.theme] ?? state.boot.appearance.theme,
        note: renderAppearance.themes.currentName() ?? "" },
      { key: "agent", symbol: "adjustments", title: "Autonomy", value: $("autonomy-value").textContent || "Loading…" },
    ],
    attention: [
      ...(!profiles().length ? [{ key: "models", title: "Add a model provider", note: "Chats need one to run", run: () => selectSettings("models", "providers") }] : []),
      ...(project && trust && !trust.trusted ? [{ key: "workspace", title: "Review project trust", note: "Project settings are restricted", run: () => selectSettings("workspace", "trust") }] : []),
      ...attention.slice(0, 5).map(item => ({ key: item.kind + ":" + item.id, title: item.name, note: integrationStatusLabel(item.status), run: () => openIntegration(item.kind, item.id) })),
    ],
  };
}

const profiles = () => state.boot?.preferences.providers ?? [];
function providerOptions(defaults = false) {
  // Only saved provider profiles are real choices. The harness's CLI default
  // is not a desktop provider and must never appear as a selectable entry.
  return [["", defaults || profiles().length ? "Choose a provider" : "No provider configured"],
    ...profiles().map((p) => [p.id, p.label])];
}
function displayResponseIdentity(metadata) {
  const profile = profiles().find(({ id }) => id === (metadata.providerProfileId ?? metadata.providerId));
  const name = (id) => id ? desktopModelName(profile, id) : undefined;
  return responseIdentity({ ...metadata, actualModel: name(metadata.actualModel), requestedModel: name(metadata.requestedModel) });
}
function modelOptions(provider) {
  const profile = profiles().find((item) => item.id === provider);
  return profile?.models.map((id) => [id, desktopModelName(profile, id)]) ??
    [["", "Provider default"]];
}
function defaultModelChoices(preferred) {
  const provider = $("default-provider").value;
  $("default-model").disabled = !provider;
  choices($("default-model"), provider ? modelOptions(provider) : [["", "Choose a provider first"]], preferred);
}
function choices(select, values, preferred) {
  select.replaceChildren(...values.map(([id, label]) => new Option(label, id)));
  if (values.some(([id]) => id === preferred)) select.value = preferred;
}

const effort = { key: "", drafts: new Map(), data: null, error: "", fallback: "", generation: 0, saving: false, savePromise: Promise.resolve() };
const effortLabel = (mode) => ({ default: "Auto", none: "Off", on: "On", xhigh: "Extra High", max: "Max" })[mode] ?? formatModelName(mode);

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
  picker.disabled = state.busy || Boolean(state.operation) || Boolean(permissionSave) || effort.saving || !effort.data || effort.data.modes.length === 1;
  const quick = $("resume-reasoning");
  if (quick) {
    quick.disabled = picker.disabled;
    quick.hidden = !(providerRuntime() && effort.data?.modes.length > 1);
    if (refreshModes && !quick.hidden) choices(quick, effort.data.modes.map(mode => [mode, effortLabel(mode)]), picker.value);
  }
  $("effort-choices")?.setAttribute("aria-busy", String(effort.saving || (!effort.data && !effort.error)));
}

function renderReasoning() {
  const data = effort.data;
  const draft = effort.drafts.get(composerKey());
  choices($("reasoning-mode"), (data?.modes ?? ["default"]).map((mode) => [mode, effortLabel(mode)]),
    data?.modes.includes(draft) ? draft : data?.effective);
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
  renderModelPicker();
  atelier.renderChat();
}

function summaryEffort() {
  // External runtimes set their own effort label in renderModel; do not
  // overwrite it with the Penguin reasoning selection.
  if (!providerRuntime()) return;
  const mode = $("reasoning-mode").value;
  $("model-picker").firstElementChild.dataset.effort = effort.data?.modes.length > 1 ? effortLabel(mode) : "";
}

async function loadReasoning(retry = false) {
  if (!state.boot || !activeProject()) return;
  const path = reasoningPath();
  const key = `${path}:${JSON.stringify(state.session?.settings ?? {})}`;
  if (key === effort.key && !retry) return;
  const generation = ++effort.generation;
  const draftKey = composerKey();
  Object.assign(effort, { key, data: null, error: "", fallback: "" });
  renderReasoning();
  syncDraft();
  try {
    const data = await request(path);
    if (generation !== effort.generation) return;
    effort.data = data;
    const selected = effort.drafts.get(draftKey) ?? data.selected;
    if (!data.modes.includes(selected)) {
      effort.fallback = `${effortLabel(selected)} is unavailable for this model. Switched to Auto.`;
      effort.drafts.set(draftKey, "default");
    }
  } catch (error) {
    if (generation !== effort.generation) return;
    effort.error = `Could not check effort options. Using Auto. ${error.message}`;
  }
  renderReasoning();
  syncDraft();
}

const formatTokens = new Intl.NumberFormat();
const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const toolPhases = {
  browserScreenshot: "Requesting a browser screenshot…",
  readFile: "Reading a file…", listFiles: "Listing files…", glob: "Finding files…", grep: "Searching files…",
  bash: "Running a command…", writeFile: "Writing a file…", editFile: "Editing a file…", applyPatch: "Applying changes…",
  conversationSearch: "Searching earlier conversations…",
  memorySearch: "Checking project memory…", memoryRead: "Reading project memory…", memoryWrite: "Saving to project memory…",
  task: "Starting a subagent…", delegate_task: "Starting a subagent…",
  orchestrator_capabilities: "Checking available agents and models…", request_secret: "Asking for a secret…", sourceList: "Listing sources…", sourceRead: "Reading a source…", loadSkill: "Loading a skill…",
};
const toolPhase = (name) => toolPhases[name] ?? (name ? `Running ${name}…` : "Running a tool…");

function toolArgsLabel({ toolName, target, bytes }) {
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
  if (!Number.isFinite(bytes) || bytes <= 0) return label;
  const size = bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${label}… ${size}`;
}

const tokenLabels = [["promptTokens", "Input"], ["completionTokens", "Output"], ["totalTokens", "Total"]];

function usageTable(rows) {
  const table = el("dl", undefined, "usage");
  for (const [label, value] of rows) table.append(el("dt", label), el("dd", value));
  return table;
}

function tokenUsageTable(totals) {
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
  ]) {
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
      cell.textContent = counts[field] === undefined ? "—" : formatTokens.format(counts[field]);
      if (counts[field] === undefined) cell.setAttribute("aria-label", "Unavailable");
    }
  }
  return table;
}

function savedChatModel(session) {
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
  renderRuntime();
  renderChatEmptyState();
  workbench.syncSideModel();
  const runtime = activeRuntime();
  const modes = providerRuntime() ? {} : vendorModes(vendorSelection()?.model);
  $("fast-mark").toggleAttribute("hidden", !modes.fast);
  $("ultracode-mark").hidden = !modes.ultracode;
  if (!providerRuntime()) {
    const { selected, effort } = renderVendorSelection();
    const model = vendorSelection()?.model ||
      (!pendingHandoff() && latestModel(state.session?.events?.slice(segmentStart()), state.liveModel)?.requestedModel);
    $("provider-label").textContent = runtimeNames[runtime];
    $("model-label").textContent = selected?.name || (model ? formatModelName(model) : "Runtime default");
    $("runtime-logo").setAttribute("href", "#i-" + modelFamilyLogo(selected?.id || model, selected?.name));
    const summary = $("model-picker").firstElementChild;
    summary.dataset.effort = selected?.efforts.length ? effortLabel(effort.value === "default"
      ? selected.defaultEffort ?? "default" : effort.value) : "";
    summary.title = runtimeNames[runtime] + " / " + $("model-label").textContent +
      (modes.fast ? " · Fast mode" : "") + (modes.ultracode ? " · Ultracode" : "");
    summary.setAttribute("aria-label", summary.title);
    renderContextUsage();
    renderModelPicker();
    syncDraft();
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
  const provider = retired ? chatModel.provider : profile?.label || runtimeInfo().label;
  const model = retired ? chatModel.model : modelId ? desktopModelName(profile, modelId) : "Provider default";
  const displayId = retired ? chatModel.model : modelId;
  $("provider-label").textContent = provider === model ? "" : provider;
  $("model-label").textContent = model;
  if (currentView.restored && currentView.running) renderRunNote();
  $("runtime-logo").setAttribute("href", "#i-" + modelFamilyLogo(displayId, model));
  summaryEffort();
  const summary = $("model-picker").firstElementChild;
  summary.title = `${provider} / ${model}${displayId && displayId !== model ? ` (${displayId})` : ""}`;
  summary.setAttribute("aria-label", `Provider and model: ${provider} / ${model}`);
  renderContextUsage();
  renderModelPicker();
  void loadReasoning();
}

function renderRunDefaults(draft) {
  const { preferences, defaults: effective } = state.boot;
  const values = draft ?? { provider: preferences.defaults?.provider ?? "", model: preferences.defaults?.model,
    maxTurns: preferences.defaults?.maxTurns ?? "", autoContinue: effective.autoContinue ?? "0" };
  choices($("default-provider"), providerOptions(true), values.provider ?? "");
  $("default-provider").options[0].disabled = true;
  defaultModelChoices(values.model);
  const { maxTurns, autoContinue } = $("defaults").elements;
  maxTurns.value = values.maxTurns;
  autoContinue.value = values.autoContinue;
  if (!draft) manualForms.get("defaults")?.rebase();
}

function renderBoot() {
  const data = state.boot;
  const project = activeProject();
  workbench.setProject(project);
  rememberSearch(false);
  updateRoute();
  $("workspace-name").textContent = project?.name ?? "Choose a project";
  $("workspace").title = project?.workspace ?? "";
  const directory = $("workspace-directory");
  directory.textContent = project?.workspace ?? (project ? "No folder selected" : "—");
  directory.title = project?.workspace ?? "";
  $("composer").hidden = !project;
  $("send-hint").hidden = !project;
  renderProjects(data.projects ?? []);
  $("version").textContent = `v${data.version}`;
  choices($("provider"), providerOptions(), state.draftModel?.provider ?? data.preferences.defaults?.provider);
  $("provider").options[0].disabled = true;
  choices($("model"), modelOptions($("provider").value), state.draftModel?.model ?? data.preferences.defaults?.model);
  renderPermission();
  syncRuntimeProject();
  renderRunDefaults(settingsUi.locked("defaults") ? Object.fromEntries(new FormData($("defaults"))) : undefined);
  $("run-auto").placeholder = "Default (" + (data.defaults.autoContinue ?? "0") + ")";
  renderBackground(data.background);
  if (!settingsUi.locked("notification-settings")) {
    const form = $("notification-settings");
    const { notifyApprovals, notifyFinishedRuns, approvalSound } = form.elements;
    notifyApprovals.checked = data.defaults.notifyApprovals !== false;
    notifyFinishedRuns.checked = data.defaults.notifyFinishedRuns !== false;
    approvalSound.checked = data.defaults.approvalSound !== false;
    approvalSound.disabled = !notifyApprovals.checked;
    if (!data.native) form.querySelector("[data-save-status]").textContent = "Preview only · Save in the desktop app";
  }
  if (!settingsUi.locked("composer-settings")) {
    const { enterToSend, duringRunMode, queueAfterRun } = $("composer-settings").elements;
    enterToSend.value = String(data.defaults.enterToSend);
    duringRunMode.value = data.defaults.duringRunMode ?? "queue";
    queueAfterRun.checked = data.defaults.queueAfterRun !== false;
    if (!data.native) $("composer-settings").querySelector("[data-save-status]").textContent = "Preview only · Save in the desktop app";
  }
  renderBindings(shortcutBindings);
  $("about-facts").replaceChildren(...usageTable([["Version", data.version], ["Saved keys", data.keyStorage ? "System keyring" : "Keyring unavailable"],
    ["Surface", data.native ? "Desktop app" : "Browser preview · settings are read-only"]]).children);
  renderAppearance(data.appearance);
  renderTrust(data.trust);
  $("settings-runtimes").replaceChildren(...state.runtimes.map(runtime => {
    const row = record(runtime.label, runtime.installed ? "Installed" : "Unavailable");
    row.dataset.search = runtime.label + " runtime";
    row.tabIndex = -1;
    return row;
  }));
  const roster = $("agent-roster");
  roster.replaceChildren(...data.agents.map((helper) => {
    const row = record(helper.name, helper.description, [], helper.permissionMode === "plan" ? "Read-only" : "Workspace policy");
    const title = row.querySelector("h3");
    if (agentColors.has(helper.color)) {
      const dot = el("span", undefined, "agent-color-dot");
      dot.dataset.agentColor = helper.color;
      dot.setAttribute("aria-hidden", "true");
      title.prepend(dot);
    }
    prependPluginIcon(title, helper.iconUrl, "agent-icon");
    return row;
  }));
  renderProviders();
  settingsUi.find();
  renderPlugins();
  renderServers();
  void skills.load();
  renderHooks();
  const tools = data.plugins.find(({ kind }) => kind === "builtin")?.capabilities ?? [];
  const descriptions = new Map(data.tools.map(({ name, description }) => [name, description]));
  $("builtin-tools").replaceChildren(...tools.map((name) => record(name, descriptions.get(name))));
  renderSources();
  renderModel();
  void loadCommands();
  renderIntegrationsOverview();
  renderSettingsDanger();
  renderOnboardingSurface();
  syncControls();
}
async function reloadBoot() {
  state.commandsKey = effort.key = "";
  const [boot, runtime, shortcuts] = await Promise.all([
    request("/api/bootstrap"), request("/api/runtimes"),
    !state.boot && request("/api/shortcuts").catch(error => {
      $("shortcut-status").textContent = error.message;
      return null;
    }),
  ]);
  if (shortcuts) shortcutBindings = shortcuts.bindings;
  for (const name of oauthPolls.keys()) {
    const server = boot.mcp.find((item) => item.name === name);
    if (state.boot?.projectId !== boot.projectId || !server || server.disabled ||
        server.transport !== "http" || server.url !== state.boot?.mcp.find((item) => item.name === name)?.url) stopOAuth(name);
  }
  const initialBoot = !state.boot;
  state.boot = boot;
  if (initialBoot) {
    restoreSavedDrafts();
    void wallpaper("GET");
  }
  state.runtimes = runtime.descriptors;
  for (const { id, label } of state.runtimes) runtimeNames[id] = label;
  state.catalog = null;
  mcpConnections.clear();
  renderBoot();
  void loadCapabilities();
  if (state.view === "mcp" && !$("mcp-catalog").hidden) void loadMcpCatalog();
}
async function save(update) {
  const result = await request("/api/preferences", "PUT", update);
  await reloadBoot();
  return result;
}

function record(title, description, actions = [], status) {
  const row = el("div", undefined, "record");
  const copy = el("div");
  copy.append(el("h3", title));
  if (description) copy.append(el("p", description));
  row.append(copy);
  if (status) row.append(el("span", status, status === "Enabled" ? "status enabled" : "status"));
  if (actions.length) {
    const controls = el("div", undefined, "row-actions");
    controls.append(...actions);
    row.append(controls);
  }
  return row;
}

function editorButton(label, action, cls) {
  const item = button(label, action, cls);
  item.dataset.edit = "";
  return item;
}

function installedRow(id) {
  return $("plugin-list").querySelector(`[data-plugin="${CSS.escape(id)}"]`);
}

function viewInstalledPlugin(id) {
  showPluginView("installed");
  const row = installedRow(id);
  row?.scrollIntoView({ block: "center" });
  row?.focus({ preventScroll: true });
}

function describePluginCapabilities(plugin) {
  const parts = [];
  for (const [list, noun] of [
    [plugin?.skills, "skill"], [plugin?.agents, "agent"],
    [plugin?.hooks, "hook"], [plugin?.mcpServers, "MCP server"],
  ]) {
    if (list?.length) parts.push(`${list.length} ${noun}${list.length === 1 ? "" : "s"}`);
  }
  return parts.length ? ` (${parts.join(", ")})` : "";
}

// A run can end while a plugin change is still saving. Its queued follow-up waits.
let pluginChange = Promise.resolve();
async function changePlugin(path, method, data) {
  if (state.operation) throw new Error("Wait for the current operation to finish.");
  let saved;
  pluginChange = new Promise(resolve => { saved = resolve; });
  state.operation = true;
  syncControls();
  try {
    const result = await request(path, method, data);
    const { plugin } = result;
    // A successful write can change commands, helpers and permissions together.
    // Keep the dialog locked through refresh, but don't resubmit a saved change
    // if refreshing the inventory fails.
    let refreshed = false;
    try {
      await reloadBoot();
      if (!$("plugins-catalog").hidden) await loadPluginView("catalog");
      if (!$("plugins-claude").hidden) await loadPluginView("claude");
      refreshed = true;
    } catch (error) {
      notice(`Plugin change saved. Could not refresh plugins: ${error.message}`);
    }
    if (refreshed) {
      const label = plugin?.displayName || plugin?.name;
      if (plugin?.error && method !== "DELETE") {
        notice(`Plugin error (${label}): ${plugin.error}`);
      } else if (method === "PATCH" && plugin) {
        savedNotice(plugin.enabled && !plugin.error
          ? `Plugin loaded: ${label}${describePluginCapabilities(plugin)}`
          : `Plugin disabled: ${label}`, result);
      } else if (method === "POST" && plugin) {
        savedNotice(plugin.enabled && !plugin.error
          ? `Plugin loaded: ${label}${describePluginCapabilities(plugin)}`
          : `Plugin installed: ${label}`, result);
      } else if (method === "PUT" && plugin) {
        savedNotice(plugin.enabled && !plugin.error
          ? `Plugin loaded: ${label}${describePluginCapabilities(plugin)}`
          : `Permissions updated for ${label}.`, result);
      } else if (method === "DELETE") {
        savedNotice("Plugin uninstalled.", result);
      }
    }
    const restorePluginFocus = () => {
      if (state.view !== "plugins" || $("dialog").open) return;
      if (!$("plugins-installed").hidden) {
        const row = plugin && installedRow(plugin.id);
        (row ?? $("install-plugin")).focus();
      } else {
        const card = [...$("plugins").querySelectorAll(".plugin-card")].find(item =>
          item.dataset.pluginId === plugin?.id && !item.closest("[hidden]"));
        card?.focus();
      }
    };
    if ($("dialog").open) $("dialog").addEventListener("close", restorePluginFocus, { once: true });
    else restorePluginFocus();
  } finally {
    state.operation = false;
    saved();
    syncControls();
  }
}

let integrationRequest = 0;
async function refreshIntegrationCounts() {
  const boot = state.boot;
  if (!boot) return false;
  const requestId = ++integrationRequest;
  const data = await request("/api/bootstrap");
  if (boot !== state.boot || requestId !== integrationRequest || boot.projectId !== data.projectId) return false;
  boot.integrations = data.integrations;
  boot.plugins = data.plugins;
  boot.skills = data.skills;
  boot.capabilities = data.capabilities;
  renderIntegrationsOverview();
  const focused = document.activeElement?.closest("[data-plugin]")?.dataset.plugin;
  renderPlugins();
  if (focused) installedRow(focused)?.focus({ preventScroll: true });
  return true;
}

function pluginFormat(entry) {
  if (entry.format === "openai") return "OpenAI / Codex";
  if (entry.format === "claude-code") return "Claude Code";
  return "";
}

function pluginImportSummary(entry) {
  const lines = [];
  if (entry.format === "openai" && !entry.skillCount && !entry.mcpCount) {
    lines.push("No supported skills or MCP servers were found.");
  }
  if (entry.permissions?.length) lines.push("Requested permissions: " +
    entry.permissions.map(key => permissionNames[key] ?? key).join(", "));
  if (entry.ignored?.length) lines.push("Not imported: " + entry.ignored.join(", "));
  return lines.join("\n");
}

function installPlugin() {
  const path = field("GitHub repository, HTTPS URL or local folder", "path", "", {
    required: true, placeholder: "google/elephant-goldfish-model",
  });
  const input = path.lastElementChild;
  const inspectFolder = field("Inspect folder before installing", "marketplace", false, { type: "checkbox" });
  const browse = browsePath(input, [["folder", "Choose folder…"]]);
  const install = data => changePlugin("/api/plugins/install", "POST", data);
  const fields = [path, ...browse, inspectFolder];
  modal("Install plugin", "Install plugin", async form => {
    const source = form.get("path").trim();
    if (!source) throw new Error("Enter a repository, HTTPS URL or absolute folder path.");
    const local = /^(?:\/|[a-z]:[\\/])/i.test(source);
    if (local && !form.has("marketplace")) {
      try {
        return await install({ path: source });
      } catch (error) {
        // Marketplace-only folders have no root plugin manifest.
        if (!["penguin-plugin.json, .claude-plugin/plugin.json, .codex-plugin/plugin.json or an Agent Plugins plugin.json is required.",
          "penguin-plugin.json or .claude-plugin/plugin.json is required.",
          "Claude plugin manifest needs a lowercase plugin name."].includes(error.message)) throw error;
      }
    }
    $("confirm").textContent = "Inspecting…";
    const controller = new AbortController();
    const cancelInspect = () => controller.abort();
    $("dialog").addEventListener("close", cancelInspect, { once: true });
    let inspected;
    try {
      inspected = await request("/api/plugins/marketplace/inspect", "POST", { source }, false, controller.signal);
    } catch (error) {
      if (controller.signal.aborted && (!input.isConnected || !$("dialog").open)) return false;
      throw error;
    } finally {
      $("dialog").removeEventListener("close", cancelInspect);
      if (input.isConnected && $("dialog").open) $("confirm").textContent = "Install plugin";
    }
    if (controller.signal.aborted || !input.isConnected || !$("dialog").open) return false;
    const { plugins, marketplace } = inspected;
    if (source !== input.value.trim()) throw new Error("The source changed. Check it and try again.");
    if (!plugins.length) throw new Error("No plugins found at this source.");
    if (plugins.length === 1) {
      const [entry] = plugins;
      if (!entry.installable) throw new Error(entry.error || "This plugin cannot be installed.");
      if (entry.alreadyInstalled) throw new Error(`${entry.name} is already installed.`);
      const data = marketplace ? { source, pluginName: entry.name } : { source };
      if (entry.format !== "openai") return install(data);
      modal(entry.displayName || entry.name, "Install plugin", () => install(data),
        [pluginPills(entry, [pluginFormat(entry)]), el("p", pluginImportSummary(entry), "plugin-import-summary")],
        "The plugin starts disabled. Review permissions before enabling it.");
      return false;
    }
    const picker = field("Plugin", "pluginName", "", { required: true, choices: [["", "Choose a plugin…"]] });
    const select = picker.lastElementChild;
    const detail = el("p", "", "muted");
    detail.id = "plugin-choice-description";
    const summary = el("p", "", "plugin-import-summary");
    summary.id = "plugin-choice-summary";
    detail.setAttribute("role", "status");
    select.setAttribute("aria-describedby", detail.id + " " + summary.id);
    for (const entry of plugins) {
      const status = entry.alreadyInstalled ? " · Installed" : !entry.installable ? " · Unavailable" : "";
      const option = new Option([entry.displayName || entry.name, pluginFormat(entry)].filter(Boolean).join(" · ") + status, entry.name);
      option.disabled = entry.alreadyInstalled || !entry.installable;
      select.add(option);
    }
    select.onchange = () => {
      const entry = plugins.find(entry => entry.name === select.value);
      detail.textContent = entry?.description ?? "";
      summary.textContent = entry ? pluginImportSummary(entry) : "";
    };
    if (!plugins.some(entry => entry.installable && !entry.alreadyInstalled)) detail.textContent = "No new plugins available.";
    modal("Choose a plugin", "Install plugin", choice => install({ source, pluginName: choice.get("pluginName") }),
      [picker, detail, summary], marketplace.displayName || marketplace.name);
    select.focus();
    return false;
  }, fields, "Install Claude Code or OpenAI / Codex plugins from a repository or local folder. New plugins start disabled.");
}

const permissionNames = {
  "tools.register": "Register tools", "commands.register": "Register commands",
  "agents.register": "Register helper agents", "mcp.register": "Register MCP servers",
  "hooks.register": "Register hooks", "ui.register": "Register interface elements",
  "filesystem.read": "Read files", "filesystem.write": "Write files",
  network: "Access the network", "shell.execute": "Run shell commands",
};

function pluginPermissions(plugin) {
  const fields = plugin.permissions.map((permission) => {
    const label = field(permissionNames[permission] ?? permission, "granted", plugin.grantedPermissions.includes(permission), { type: "checkbox" });
    label.lastElementChild.value = permission;
    label.prepend(label.lastElementChild);
    label.append(el("small", permission));
    label.className = "plugin-permission";
    return label;
  });
  modal(`Permissions for ${plugin.name}`, "Save permissions", (form) =>
    changePlugin(`/api/plugins/${plugin.id}/permissions`, "PUT", { granted: form.getAll("granted") }), fields,
  plugin.enabled ? "Revoking a requested permission also disables this plugin." : "Grant every requested permission to enable this plugin.");
}

function pluginLogo(url) {
  const logo = el("span", undefined, "catalog-logo");
  logo.setAttribute("aria-hidden", "true");
  prependPluginIcon(logo, url, "plugin-icon");
  if (!logo.firstChild) logo.append(icon("plugin"));
  return logo;
}

function pluginLink(parent, label, url) {
  if (!url) return;
  const link = catalogLink(label, url);
  if (link.hasAttribute("href")) parent.append(link);
}

function pluginPills(entry, labels = []) {
  const pills = el("div", undefined, "plugin-meta-pills");
  for (const [count, noun] of [
    [entry.skillCount ?? entry.skills?.length, "skill"], [entry.agentCount ?? entry.agents?.length, "agent"],
    [entry.hookCount ?? entry.hooks?.length, "hook"], [entry.mcpCount ?? entry.mcpServers?.length, "MCP server"],
  ]) {
    if (count) labels.push(`${count} ${noun}${count === 1 ? "" : "s"}`);
  }
  for (const label of labels.filter(Boolean)) pills.append(el("span", label));
  return pills;
}

function pluginOrigin(origin) {
  if (origin?.catalogId) return "catalog: " + origin.catalogId;
  if (origin?.kind === "claude-import") return "Claude Code import";
  if (origin?.kind === "github") return "github: " + origin.repo;
  if (origin?.kind === "git") return "git: " + origin.url;
  return "local";
}

function renderPlugins() {
  const installed = state.boot.plugins.filter(({ kind }) => kind === "penguin").sort((a, b) => a.name.localeCompare(b.name));
  const list = $("plugin-list");
  list.replaceChildren(...installed.map((plugin) => {
    const path = `/api/plugins/${plugin.id}`;
    const toggle = button(plugin.enabled ? "Disable" : "Enable", () =>
      changePlugin(path, "PATCH", { enabled: !plugin.enabled }).catch((error) => notice(error.message)));
    const granted = plugin.permissions.filter((permission) => plugin.grantedPermissions.includes(permission)).length;
    toggle.disabled = !plugin.enabled && (!plugin.compatible || granted !== plugin.permissions.length);
    if (toggle.disabled) {
      toggle.title = plugin.compatibilityError || "Grant every requested permission to enable this plugin.";
      describeDisabled(toggle, toggle.title);
    }
    const actions = [toggle];
    if (plugin.permissions.length) actions.push(button("Permissions…", () => pluginPermissions(plugin)));
    actions.push(button("Uninstall", () => modal(`Uninstall ${plugin.name}?`, "Uninstall plugin", () =>
      changePlugin(path, "DELETE"), [], "Remove the installed copy and its saved permissions from Penguin."), "danger"));
    const status = plugin.error ? "Unavailable" : !plugin.compatible ? "Incompatible" : plugin.enabled ? "Enabled" : "Disabled";
    const row = record(plugin.displayName || plugin.name, plugin.description, actions, status);
    row.tabIndex = -1;
    row.classList.add("plugin-card");
    row.dataset.plugin = plugin.id;
    const details = row.firstElementChild;
    const title = details.firstElementChild;
    const item = integrationItemFor("plugins", "plugin:" + plugin.id);
    const statusKey = item?.status ?? (plugin.error || !plugin.compatible ? "unavailable" : !plugin.enabled ? "off" : "active");
    title.append(" ", statusChip(statusKey, item?.reason));
    title.prepend(pluginLogo(plugin.iconUrl));
    if (!plugin.error) {
      title.append(el("span", `v${plugin.version}`, "plugin-version"));
      const meta = el("p", [plugin.author?.name, pluginOrigin(plugin.installOrigin)].filter(Boolean).join(" · "), "plugin-meta");
      pluginLink(meta, "Homepage", plugin.homepage);
      pluginLink(meta, "Repository", plugin.repository);
      details.append(meta, pluginPills(plugin, [plugin.enabled && !plugin.error && "Plugin loaded", pluginFormat(plugin)]));
      if (plugin.format === "openai" && !plugin.skills?.length && !plugin.mcpServers?.length) {
        details.append(el("p", "No supported skills or MCP servers were found.", "plugin-issue"));
      }
      if (plugin.ignored?.length) {
        const ignored = el("details", undefined, "plugin-ignored");
        ignored.append(el("summary", `Ignored (${plugin.ignored.length})`));
        for (const reason of plugin.ignored) ignored.append(el("p", reason));
        details.append(ignored);
      }
      details.append(el("small", plugin.permissions.length ? `${granted} of ${plugin.permissions.length} permissions granted` : "No permissions requested"));
    }
    if (plugin.compatibilityError) details.append(el("p", plugin.compatibilityError, "plugin-issue"));
    return row;
  }));
  if (!installed.length) {
    list.append(statePanel("empty", "No plugins installed",
      "No plugins installed. Browse the catalog or install from a repository or folder.",
      state.boot.native ? "Install plugin…" : "Browse catalog",
      () => state.boot.native ? installPlugin() : showPluginView("catalog"), { id: "plugins-empty" }));
  }
}

let pluginCatalog;
let pluginViewRequest = 0;

function showPluginView(view) {
  for (const tab of document.querySelectorAll(".plugin-views button")) {
    const id = tab.getAttribute("aria-controls");
    const selected = id === "plugins-" + view;
    tab.setAttribute("aria-pressed", String(selected));
    $(id).hidden = !selected;
  }
  if (view !== "installed") void loadPluginView(view);
}

async function loadPluginView(view) {
  const current = ++pluginViewRequest;
  const catalog = view === "catalog";
  const list = $(`plugin-${view}-list`);
  const status = $(`plugin-${view}-status`);
  const category = $("plugin-catalog-category");
  if (catalog) {
    pluginCatalog = undefined;
    category.disabled = true;
  }
  list.replaceChildren();
  status.textContent = catalog ? "Loading catalog…" : "Looking for local Claude Code plugins…";
  status.dataset.state = "loading";
  list.replaceChildren(statePanel("loading", catalog ? "Loading plugin catalog…" : "Looking for local Claude Code plugins…", ""));
  try {
    const data = await request(catalog ? "/api/plugins/catalog" : "/api/plugins/claude-local");
    if (current !== pluginViewRequest) return;
    status.dataset.state = "";
    if (catalog) {
      pluginCatalog = data;
      choices(category, [["", "All categories"], ...data.categories.map(({ id, name }) => [id, name])], category.value);
      category.disabled = false;
      renderPluginCatalog();
    } else {
      status.textContent = data.plugins.length ? "Import a disabled copy without changing Claude Code." : "No local Claude Code plugins found.";
      if (data.plugins.length) list.replaceChildren(...data.plugins.map(entry => pluginCard(entry, false)));
      else list.replaceChildren(statePanel("empty", "No local Claude Code plugins found",
        "Local Claude Code plugin folders appear here when they are available on this machine.",
        "Refresh", () => loadPluginView(view)));
    }
  } catch (error) {
    if (current !== pluginViewRequest) return;
    status.textContent = "";
    status.dataset.state = "error";
    list.replaceChildren(statePanel("error", "Could not load plugins", error.message, "Retry", () => loadPluginView(view)));
  }
}

function renderPluginCatalog() {
  if (!pluginCatalog) return;
  const category = $("plugin-catalog-category").value;
  const format = $("plugin-catalog-format").value;
  const query = $("plugin-catalog-search").value.trim().toLowerCase();
  const entries = pluginCatalog.entries.filter(entry => (!category || entry.category === category) && (!format || entry.format === format) &&
    [entry.id, entry.name, entry.description, entry.provider.name, pluginFormat(entry), ...(entry.highlights ?? [])].join(" ").toLowerCase().includes(query));
  $("plugin-catalog-status").textContent = entries.length
    ? `${entries.length} plugin${entries.length === 1 ? "" : "s"}` : "No matching plugins.";
  $("plugin-catalog-status").dataset.state = entries.length ? "" : "empty";
  $("plugin-catalog-list").replaceChildren(...(entries.length ? entries.map(entry => pluginCard(entry, true)) : [
    statePanel("empty", "No matching plugins", "Try a different search, format or category.", "Clear filters", () => {
      $("plugin-catalog-search").value = "";
      $("plugin-catalog-category").value = "";
      $("plugin-catalog-format").value = "";
      renderPluginCatalog();
    }),
  ]));
}

function pluginCard(entry, catalog) {
  const card = el("article", undefined, "catalog-entry plugin-card");
  card.dataset.pluginId = entry.installedPluginId ?? entry.id;
  card.tabIndex = -1;
  const header = el("header");
  const title = el("div");
  title.append(el("h3", entry.displayName || entry.name));
  title.append(el("p", catalog ? `${entry.provider.name} · ${entry.provider.type}` : `v${entry.version}`, "muted"));
  header.append(pluginLogo(catalog ? entry.logoUrl : entry.iconUrl), title);
  const installed = catalog ? entry.installationStatus !== "not-installed" : entry.alreadyInstalled;
  const labels = catalog ? [pluginFormat(entry), entry.featured && "Featured", entry.license,
    installed && (entry.installationStatus === "enabled" ? "Enabled" : "Installed")] : [entry.scope, entry.marketplace];
  card.append(header, pluginPills(entry, labels));
  if (entry.description) card.append(el("p", entry.description));
  if (entry.highlights?.length) {
    const highlights = el("ul");
    highlights.append(...entry.highlights.map(text => el("li", text)));
    card.append(highlights);
  }
  const actions = el("div", undefined, "row-actions");
  if (catalog) {
    pluginLink(actions, "Repository", entry.repository);
    pluginLink(actions, "Documentation", entry.documentationUrl);
  }
  if (installed) {
    if (catalog) actions.append(button("View installed", () => viewInstalledPlugin(entry.installedPluginId)));
    else actions.append(el("span", "Installed", "status enabled"));
  } else {
    const label = catalog ? "Install" : "Import";
    const install = button(label, async () => {
      install.disabled = true;
      install.textContent = catalog ? "Installing…" : "Importing…";
      try {
        await changePlugin("/api/plugins/install", "POST", catalog ? { catalogId: entry.id } : { claudeLocalKey: entry.key });
      } catch (error) {
        notice(error.message);
        install.disabled = false;
        install.textContent = label;
        if (install.isConnected) install.focus();
      }
    }, "primary");
    install.setAttribute("aria-label", `${label} ${entry.displayName || entry.name}`);
    actions.append(install);
  }
  card.append(actions);
  return card;
}

async function testProviderConnection(profile, signal) {
  try {
    const result = await request(`/api/providers/${encodeURIComponent(profile.id)}/test`, "POST", {}, false, signal);
    const ok = result?.ok === true && result.id === profile.id;
    const parts = [ok ? "Connection successful." : result?.error || "Connection failed."];
    if (Number.isFinite(result?.durationMs)) parts.push(`${Math.round(result.durationMs)} ms`);
    const models = ok && Array.isArray(result.models) ? result.models : undefined;
    if (models) parts.push(`${models.length} model${models.length === 1 ? "" : "s"}`);
    return { state: ok ? "active" : "error", text: parts.join(" · "), ...(models ? { models } : {}) };
  } catch (error) {
    return { state: error.status === 501 ? "unavailable" : "error", text: error.message || "Connection test failed." };
  }
}

const atelier = mountModelAtelier({ $, el, button, icon, state, ui: settingsUi, request, save, saveDefaults: saveRunDefaults, notice, savedNotice, modal, field, editorButton,
  profiles, modelPreference, desktopModelName, formatModelName, formatTokens, effortLabel, reasoningLevels, providerDialog, modelSettingsDialog,
  testProviderConnection, statusChip, statePanel, reloadBoot, syncControls, settingsBusy: () => settingsBusy(), describeDisabled, modelFamilyLogo,
  navigate: selectSettings,
  // The current chat keeps its own model and reasoning; the strip drives the composer's controls.
  chat() {
    if (!state.session?.id || !providerRuntime()) return null;
    const apply = (id, value) => {
      $(id).value = value;
      $(id).dispatchEvent(new Event("change"));
    };
    return {
      title: displayText(state.session.title), provider: $("provider").value, model: $("model").value, data: effort.data, mode: $("reasoning-mode").value,
      busy: Boolean(state.busy || state.operation || effort.saving),
      setReasoning: mode => apply("reasoning-mode", mode),
      setModel(provider, model) {
        $("provider").value = provider;
        choices($("model"), modelOptions(provider), model);
        $("model").dispatchEvent(new Event("change"));
      },
      open() {
        show("chat");
        $("model-picker").open = true;
        $("model-picker").firstElementChild.focus();
      },
    };
  } });
let suggestedFor;
const renderProviders = () => {
  atelier.render();
  // Quick setup lists only models that no provider has yet.
  const models = JSON.stringify(profiles().map(profile => [profile.baseUrl, profile.models]));
  if (models === suggestedFor || selectedSection()?.dataset.settings !== "models") return;
  suggestedFor = models;
  catalogUi.open();
};

const providerPresets = [
  ["OpenAI", "https://api.openai.com/v1"], ["Anthropic", "https://api.anthropic.com/v1"], ["DeepSeek", "https://api.deepseek.com"],
  ["OpenRouter", "https://openrouter.ai/api/v1"], ["Ollama", "http://localhost:11434/v1"], ["LM Studio", "http://localhost:1234/v1"],
];
function validProviderUrl(value) {
  if (value.length > 2000 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || /[?#]/.test(url.href)) return false;
  return url.protocol === "https:" || (url.protocol === "http:" &&
    /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/.test(url.hostname));
}

function providerModelPicker({ models, names }, input, apply) {
  const panel = el("div", undefined, "provider-picker");
  const search = el("input");
  search.type = "search";
  search.placeholder = "Search models";
  search.setAttribute("aria-label", search.placeholder);
  search.onkeydown = event => { if (event.key === "Enter") event.preventDefault(); };
  const existing = new Set(input.value.split(/[\n,]+/).map(id => id.trim()).filter(Boolean));
  const selected = new Set(existing);
  const results = el("div", undefined, "provider-results");
  const actions = el("div", undefined, "provider-presets");
  const use = button("", () => {
    input.value = [...existing].filter(id => selected.has(id)).concat(models.filter(id => !existing.has(id) && selected.has(id))).join("\n");
    apply();
  }, "primary");
  function count() {
    use.textContent = `Use ${selected.size} model${selected.size === 1 ? "" : "s"}`;
  }
  const rows = models.map(id => {
    const row = el("label");
    const text = el("span", id);
    const name = names && Object.hasOwn(names, id) && names[id];
    if (name && name !== id) text.append(el("small", name, "muted"));
    const check = el("input");
    check.type = "checkbox";
    check.checked = existing.has(id);
    check.onchange = () => {
      if (check.checked) selected.add(id);
      else selected.delete(id);
      count();
    };
    row.append(text, check);
    results.append(row);
    return { row, check, id, match: text.textContent.toLowerCase() };
  });
  const empty = el("small", "No matching models.", "muted");
  empty.hidden = true;
  search.oninput = () => {
    const query = search.value.trim().toLowerCase();
    for (const { row, match } of rows) row.hidden = !match.includes(query);
    empty.hidden = rows.some(({ row }) => !row.hidden);
    results.scrollTop = 0;
  };
  function select(checked) {
    for (const { row, check } of rows) {
      if (checked && row.hidden) continue;
      check.checked = checked;
      check.onchange();
    }
  }
  actions.append(button("Select all shown", () => select(true)), button("Clear", () => select(false)), use);
  count();
  panel.append(search, results, empty, actions);
  return panel;
}

function providerDialog(item, options = {}) {
  const id = item?.id ?? "profile-" + crypto.randomUUID();
  // A catalog suggestion only fills in the form. Nothing is saved before the user does.
  const { suggestion } = options;
  const name = field("Provider name", "label", item?.label ?? suggestion?.label, { required: true });
  const baseUrl = field("Base URL", "baseUrl", item?.baseUrl ?? suggestion?.baseUrl, { type: "url", required: true, placeholder: "https://example.com/v1" });
  const apiKey = field("API key", "key", "", { type: "password", placeholder: item?.hasKey ? "Saved in keyring" : "Optional for endpoints without authentication" });
  const models = field("Model IDs", "models", [...new Set([...(item?.models ?? []), ...(item?.disabledModels ?? []), ...(suggestion ? [suggestion.model] : [])])].join("\n"), { multiline: true, required: true, placeholder: "One model ID per line" });
  const inputs = [name, baseUrl, apiKey, models].map(wrap => wrap.lastElementChild);
  const [nameInput, urlInput, keyInput, modelsInput] = inputs;
  const test = field("Test the connection after saving", "testOnSave", options.testOnSave || !item, { type: "checkbox" });
  test.prepend(test.lastElementChild);
  if (options.onSaved) test.hidden = true;
  const review = el("p", undefined, "muted");
  const endpoint = [name, baseUrl];
  if (!item) {
    const presets = el("div", undefined, "provider-presets");
    presets.setAttribute("role", "group");
    presets.setAttribute("aria-label", "Fill in a known endpoint");
    presets.append(...providerPresets.map(([label, url]) => button(label, () => {
      // Replace values from another preset, never a name the user typed.
      if (!nameInput.value.trim() || providerPresets.some(([preset]) => preset === nameInput.value)) nameInput.value = label;
      urlInput.value = url;
      resetPicker();
      $("dialog-body").querySelector('[name="key"]').focus();
    }, "filter-chip")));
    endpoint.unshift(presets);
  }
  const credentials = [apiKey];
  if (item?.hasKey) {
    apiKey.append(el("small", "Enter a key for the new endpoint if you change the base URL.", "muted"));
    const clear = field("Clear saved API key", "clearKey", false, { type: "checkbox" });
    clear.prepend(clear.lastElementChild);
    credentials.push(clear);
  }
  const status = el("small", undefined, "muted");
  status.setAttribute("role", "status");
  const picker = el("div");
  let pending;
  function resetPicker() {
    pending?.abort();
    pending = undefined;
    picker.replaceChildren();
    status.textContent = "";
    sync();
  }
  const fetchModels = button("Fetch models", async () => {
    resetPicker();
    pending = new AbortController();
    const { signal } = pending;
    fetchModels.disabled = true;
    status.textContent = "Fetching models…";
    try {
      const clear = list.querySelector('[name="clearKey"]')?.checked;
      const result = await request("/api/providers/models/discover", "POST", {
        baseUrl: urlInput.value, id: item?.id, key: keyInput.value.trim() || (clear ? "" : undefined),
      }, false, signal);
      if (signal.aborted || !list.isConnected || !$("dialog").open) return;
      if (!result.ok) throw new Error(result.error);
      status.textContent = "";
      picker.append(providerModelPicker(result, modelsInput, () => {
        resetPicker();
        modelsInput.focus();
      }));
      picker.querySelector("input").focus();
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message;
    } finally {
      if (!signal.aborted) {
        pending = undefined;
        sync();
      }
    }
  }, "provider-fetch");
  const tools = el("div", undefined, "provider-presets");
  tools.append(fetchModels, status);
  for (const input of [urlInput, keyInput, modelsInput, ...credentials.slice(1)]) input.addEventListener("input", resetPicker);
  const steps = [["Endpoint", endpoint, () => nameInput.value.trim() && urlInput.validity.valid],
    ["Credentials", credentials, () => urlInput.validity.valid && urlInput.value], ["Models", [tools, picker, models], () => modelsInput.value.trim()],
    ["Test and review", [review, test], () => nameInput.value.trim() && urlInput.validity.valid && modelsInput.value.trim()]];
  const list = el("ol", undefined, "provider-steps");
  list.append(...steps.map(([title, nodes], index) => {
    const step = el("li");
    const heading = el("div", undefined, "provider-step-title");
    heading.append(el("span", String(index + 1).padStart(2, "0"), "row-index"), el("strong", title));
    step.append(heading, ...nodes);
    return step;
  }));
  function sync() {
    fetchModels.disabled = Boolean(pending) || !validProviderUrl(urlInput.value);
    steps.forEach(([, , ready], index) => { list.children[index].dataset.state = ready() ? "done" : "open"; });
    const count = modelsInput.value.split("\n").filter(line => line.trim()).length;
    const host = URL.canParse(urlInput.value) ? new URL(urlInput.value).host : "";
    review.textContent = host && count ? `${nameInput.value.trim() || "This provider"} will use ${host} with ${count} model${count === 1 ? "" : "s"}.${!test.hidden && test.firstElementChild.checked ? " The connection is tested after saving, because the key is read from the keyring." : ""}`
      : "Enter an endpoint and at least one model ID.";
  }
  list.oninput = event => { if (!picker.contains(event.target)) sync(); };
  $("dialog").addEventListener("close", () => pending?.abort(), { once: true });
  sync();
  modal(item ? "Edit provider" : "Add provider", "Save provider", async (form) => {
    const { testOnSave, ...values } = Object.fromEntries(form);
    // The list shows disabled models too, so leaving one out removes it.
    await save({ ...values, kind: "provider", id, clearKey: form.has("clearKey"), includeDisabled: true });
    const savedProfile = profiles().find((profile) => profile.id === id);
    if (!savedProfile) return;
    if (options.onSaved) options.onSaved(savedProfile);
    else if (testOnSave) {
      void testProviderConnection(savedProfile).then(result => {
        if (!profiles().includes(savedProfile)) return;
        notice(`${savedProfile.label} saved. ${result.text}`, result.state === "active" ? "success" : "warning");
      });
    }
  }, [list], state.boot.keyStorage ? undefined : "Unlock a system keyring to save an API key.");
}

function modelSettingsDialog(profile) {
  const model = field("Model", "model", profile.models[0], { choices: modelOptions(profile.id) });
  const id = el("code");
  const name = field("Display name", "name", "", { title: "Optional. The model ID is used for API requests." });
  name.lastElementChild.maxLength = 160;
  const contextWindow = field("Context window (tokens)", "contextWindow", "", {
    type: "number", min: 1, placeholder: "Not detected",
  });
  const maxTokens = field("Max output tokens", "maxTokens", "", {
    type: "number", min: 1, max: 1_000_000,
    placeholder: profile.protocol === "anthropic" ? "Default (16,384)" : "Provider default",
  });
  const mapping = profile.protocol === "anthropic" ? "output_config.effort" : "reasoning_effort";
  const modes = [["automatic", "Automatic"], ["manual", "Manual"]];
  if (profile.protocol !== "anthropic") modes.push(["thinking", "Thinking on/off"]);
  const control = field("Reasoning support", "mode", "automatic", { choices: modes });
  const thinkingNote = el("p", "On sends thinking.type = enabled. Off sends thinking.type = disabled.", "muted");
  const detected = el("p", undefined, "muted");
  const levels = el("fieldset", undefined, "model-effort-levels");
  const modelInput = model.lastElementChild;
  const controlInput = control.lastElementChild;
  const nameInput = name.lastElementChild;
  const contextInput = contextWindow.lastElementChild;
  function showLevels(selected = []) {
    const manual = controlInput.value === "manual";
    thinkingNote.hidden = controlInput.value !== "thinking";
    levels.hidden = !manual;
    levels.replaceChildren(el("legend", "Effort levels supported by this model"));
    if (!manual) return;
    for (const level of reasoningLevels(mapping)) {
      const item = field(effortLabel(level), "level", selected.includes(level), { type: "checkbox" });
      item.lastElementChild.value = level;
      item.prepend(item.lastElementChild);
      levels.append(item);
    }
    levels.append(el("small", "Select the levels documented for this model. Leave all unchecked to use model-controlled effort.", "muted"));
  }
  function showModel() {
    id.textContent = modelInput.value;
    const saved = modelPreference(profile, modelInput.value);
    const advertised = saved?.discovered?.reasoning;
    nameInput.value = saved?.name ?? "";
    nameInput.placeholder = saved?.discovered?.name || formatModelName(modelInput.value);
    contextInput.value = saved?.contextWindow ?? "";
    maxTokens.lastElementChild.value = saved?.maxTokens ?? "";
    contextInput.placeholder = advertised?.contextWindow
      ? `Detected: ${formatTokens.format(advertised.contextWindow)}`
      : "Not detected; enter a limit";
    controlInput.value = saved?.reasoning?.control === "thinking.type" && profile.protocol !== "anthropic"
      ? "thinking" : saved?.reasoning ? "manual" : "automatic";
    detected.textContent = advertised?.levels.length
      ? `Provider advertises ${advertised.levels.map(effortLabel).join(", ")}.`
      : advertised && !advertised.levelsUnknown ? "The provider advertises no configurable effort levels."
      : "Refresh the model list to check for published capabilities.";
    controlInput.disabled = Boolean(advertised && !advertised.levelsUnknown);
    if (controlInput.disabled) controlInput.value = "automatic";
    showLevels(saved?.reasoning?.levels);
  }
  modelInput.onchange = showModel;
  controlInput.onchange = () => showLevels(modelPreference(profile, modelInput.value)?.discovered?.reasoning?.levels);
  showModel();
  modal(`Models for ${profile.label}`, "Save model settings", (form) =>
    save({ ...Object.fromEntries(form), mode: controlInput.value, kind: "providerModelSettings", id: profile.id, levels: form.getAll("level") }),
    [model, id, name, contextWindow, maxTokens, control, detected, thinkingNote, levels]);
}

const httpAuthOptions = [["", "Browser OAuth or no credential"], ["bearer", "Bearer token"], ["basic", "Basic authentication"], ["api-key", "API key (X-API-Key)"], ["header", "Custom header"]];
const mcpConnections = new Map();
const connectionLabel = {
  connected: "Connected at last check", unavailable: "Connection failed", blocked: "Blocked by sandbox policy",
  "credential-unavailable": "Saved credential could not be unlocked",
};
const credentialLabel = { keyring: "Credential saved in keyring", environment: "Credential configured via environment",
  required: "Credential required", configured: "Authentication configured", none: "No credential configured" };
let catalogData;
let catalogRequest = 0;

function showMcpCatalog(open, data) {
  $("mcp-catalog").hidden = !open;
  $("mcp-configured").hidden = open;
  $("mcp-catalog-tab").setAttribute("aria-pressed", String(open));
  $("mcp-configured-tab").setAttribute("aria-pressed", String(!open));
  $("add-mcp").hidden = open;
  if (open && data) setMcpCatalog(data);
  else if (open) void loadMcpCatalog();
}

function setMcpCatalog(data) {
  catalogData = data;
  const category = $("mcp-category");
  choices(category, [["", "All categories"], ...data.categories.map(({ id, name }) => [id, name])], category.value);
  category.disabled = false;
  renderMcpCatalog();
  syncControls();
}

async function loadMcpCatalog() {
  const project = activeProject()?.id;
  const current = ++catalogRequest;
  catalogData = undefined;
  $("mcp-category").disabled = true;
  $("mcp-catalog-status").dataset.state = "loading";
  $("mcp-catalog-list").replaceChildren(statePanel("loading", "Loading MCP catalog…", ""));
  $("mcp-catalog-status").textContent = "Loading catalog…";
  try {
    const data = await request(`/api/mcp/catalog${project ? `?projectId=${encodeURIComponent(project)}` : ""}`);
    if (current !== catalogRequest || project !== activeProject()?.id) return;
    $("mcp-catalog-status").dataset.state = "";
    setMcpCatalog(data);
  } catch (error) {
    if (current !== catalogRequest) return;
    $("mcp-catalog-status").dataset.state = "error";
    $("mcp-catalog-status").textContent = error.message;
    $("mcp-catalog-list").replaceChildren(statePanel("error", "Could not load the MCP catalog",
      error.message, "Retry", () => void loadMcpCatalog()));
  }
}

function catalogLink(label, url) {
  const link = el("a", label);
  if (URL.canParse(url) && new URL(url).protocol === "https:") link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function renderMcpCatalog() {
  if (!catalogData) return;
  const category = $("mcp-category").value;
  const query = $("mcp-search").value.trim().toLowerCase();
  const entries = catalogData.entries.filter((entry) => (!category || entry.category === category) &&
    `${entry.name} ${entry.description} ${entry.provider.name}`.toLowerCase().includes(query));
  $("mcp-catalog-status").textContent = entries.length
    ? entries.length + (entries.length === 1 ? " server" : " servers") : "No matching MCP servers.";
  $("mcp-catalog-status").dataset.state = entries.length ? "" : "empty";
  if (!entries.length) {
    $("mcp-catalog-list").replaceChildren(statePanel("empty", "No matching MCP servers",
      "Try a different search or category.", "Clear filters", () => {
        $("mcp-search").value = "";
        $("mcp-category").value = "";
        renderMcpCatalog();
      }));
    return;
  }
  $("mcp-catalog-list").replaceChildren(...entries.map((entry) => {
    const card = el("article", undefined, "catalog-entry");
    const header = el("header");
    const logo = el("span", entry.provider.name.slice(0, 1), "catalog-logo");
    logo.setAttribute("aria-hidden", "true");
    if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(entry.provider.logoUrl)) {
      const image = el("img");
      image.alt = "";
      image.onload = () => logo.replaceChildren(image);
      image.src = entry.provider.logoUrl;
    }
    const title = el("div");
    title.append(el("h3", entry.name), el("p", `${entry.provider.name} · ${entry.provider.type}`, "muted"));
    header.append(logo, title);
    const details = usageTable([
      ["Configuration", { "not-configured": "Not configured", disabled: "Configured and disabled", configured: "Configured" }[entry.installationStatus]],
      ["Installation", entry.installation.kind === "hosted" ? "Hosted endpoint" : "Manual setup · package presence not checked"],
      ["Authentication", entry.authentication.detail ?? `API key · ${entry.authentication.environmentVariable}`],
      ["Transport", entry.compatibility.transports.join(", ").toUpperCase() +
        (entry.compatibility.minimumNodeMajor ? ` · Node.js ${entry.compatibility.minimumNodeMajor}+` : "")],
      ["Permissions", entry.permissions.map((permission) => ({
        "external-mcp": "External MCP approval", "outbound-network": "Outbound network access", "local-files": "Local file access",
      })[permission] ?? permission).join(", ")],
    ]);
    for (const { name, disabled, transportSupported } of entry.configurations) {
      const server = state.boot.mcp.find((item) => item.name === name);
      const connection = !transportSupported ? "Unsupported transport" : disabled ? "Disabled"
        : connectionLabel[mcpConnections.get(name)] ?? "Connection not checked";
      details.append(el("dt", name), el("dd", `${connection} · ${credentialLabel[server?.credentialSource] ?? "Credential status unknown"}`));
    }
    const actions = el("div", undefined, "row-actions");
    actions.append(catalogLink("Documentation", entry.documentationUrl), catalogLink("Installation guide", entry.installation.instructionsUrl));
    if (entry.configurations.length) actions.append(button("View configured servers", () => showMcpCatalog(false)));
    if (entry.authentication.type === "oauth") {
      actions.append(el("small", "Use the server authentication settings to connect.", "muted"));
    }
    if (state.boot.native && activeProject()) {
      actions.append(editorButton("Configure server…", () => mcpDialog(undefined, entry)));
    }
    const location = entry.installation.packageName ?? entry.installation.command ?? entry.installation.url;
    card.append(header, el("p", entry.description), el("code", location), details, actions);
    return card;
  }));
}

function projectMcpSwitch(server) {
  return projectSwitch("mcp:" + server.name, server.name, Boolean(server.enabledInProject));
}

function projectSwitch(id, name, enabled) {
  const line = el("div", undefined, "mcp-access");
  const label = "Enabled in this project";
  const toggle = button("", async () => {
    toggle.disabled = true;
    try {
      await request("/api/capabilities", "PATCH", { runtime: "penguin", id,
        projectId: activeProject().id, enabled: !enabled });
      await reloadBoot();
    } catch (error) {
      toggle.disabled = settingsBusy();
      notice(error.message);
    }
  }, "capability-toggle");
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-label", label + " · " + name + " · Penguin");
  toggle.setAttribute("aria-checked", String(enabled));
  toggle.disabled = settingsBusy();
  line.append(toggle, el("span", label + " · Penguin"));
  return line;
}

function sharedMcpRuntimes(server) {
  if (!server || isReservedOrchestratorName(server.name ?? "")) return [];
  if (server.transport === "http") {
    const url = URL.canParse(server.url) ? new URL(server.url) : null;
    if (url?.protocol !== "https:" || url.username || url.password) return [];
  } else if (server.transport !== "stdio" || typeof server.command !== "string" || !server.command.trim()) return [];
  return state.runtimes.filter(({ id, mcp }) => mcp === "shared-https" &&
    (server.shareWithRuntimes?.includes(id) || (id === "antigravity" && server.shareWithAntigravity)));
}

function renderServers() {
  const restore = rowFocus($("servers"), "data-server");
  const container = $("servers");
  container.replaceChildren(...state.boot.mcp.map((server) => {
    const remote = server.transport === "http";
    const endpoint = remote && URL.canParse(server.url) ? new URL(server.url) : null;
    const transport = endpoint ? endpoint.protocol.slice(0, -1).toUpperCase() : remote ? "HTTP(S)" : "Local process";
    const scope = server.scope ?? (server.custom ? "project" : "config");
    const global = scope === "global";
    const actions = scope !== "config" ? [
      editorButton("Edit", () => mcpDialog(server)),
      ...(!global || server.disabled ? [editorButton(server.disabled ? "Enable server" : "Disable server",
        () => save({ kind: "toggleMcp", name: server.name }).catch((error) => notice(error.message)))] : []),
      editorButton("Remove", () => modal("Remove MCP server?", "Remove server", () => save({ kind: "removeMcp", name: server.name }), [], global ? "Remove " + server.name + " from all projects?" : server.name), "danger"),
    ] : [];
    if (!server.disabled && server.enabledInProject !== false) actions.unshift(editorButton("Check connection", () => void discover(server.name)));
    if (remote && !server.disabled && server.oauthStatus !== "connected") {
      const waiting = oauthPolls.has(server.name);
      actions.unshift(editorButton(waiting ? "Restart browser sign-in…" : "Sign in with browser…", () => {
        if (waiting) stopOAuth(server.name);
        void oauthConnect(server);
      }));
    }
    if (remote && ["connected", "expired"].includes(server.oauthStatus)) {
      actions.push(editorButton("Disconnect OAuth", () => void oauthDisconnect(server)));
    }
    const row = record(server.name, endpoint ? `${transport} / ${endpoint.host}` : transport, actions,
      server.disabled ? "Disabled" : server.projectOptIn ? "Opt-in required" : server.enabledInProject === false ? "Off here" : connectionLabel[mcpConnections.get(server.name)] ?? "Connection not checked");
    row.dataset.scope = scope;
    row.dataset.server = server.name;
    row.classList.add("mcp-server-row");
    const copy = row.firstElementChild;
    const heading = copy.querySelector("h3");
    if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(server.logoUrl ?? "")) {
      const logo = el("span", undefined, "catalog-logo mcp-server-logo");
      logo.setAttribute("aria-hidden", "true");
      const image = el("img");
      image.alt = "";
      image.src = server.logoUrl;
      logo.append(image);
      heading.prepend(logo);
    }
    heading.append(el("span", global ? "All projects" : scope === "project" ? "This project only" : "penguin.json", "mcp-scope"));
    copy.append(mcpStepper(server));
    row.dataset.integrationStatus = integrationItemFor("mcp", "mcp:" + server.name)?.status ??
      (server.disabled || server.enabledInProject === false ? "off" : "active");
    if (global) {
      if (!server.disabled) copy.append(projectMcpSwitch(server));
      copy.append(el("small", "Access is granted per project. " + (remote ? "Browser sign-in is shared by enabled projects." : "Runs in the calling project’s sandbox.")));
    } else if (scope === "project") copy.append(el("small", "Legacy workspace entry. A local definition takes precedence over a global one with the same name."));
    if (!(remote && server.oauthStatus === "connected" && server.credentialSource === "none")) copy.append(el("small", credentialLabel[server.credentialSource] ?? "Credential status unknown"));
    if (remote) {
      const status = server.oauthStatus ?? "disconnected";
      const badge = el("small", `OAuth · ${status}`, "oauth-state");
      badge.dataset.status = status;
      row.firstElementChild.append(badge);
      if (oauthPolls.has(server.name)) row.firstElementChild.append(el("small", "Waiting for browser authorization…"));
      if (server.disabled) row.firstElementChild.append(el("small", "Enable the server to try browser sign-in."));
    }
    const shared = sharedMcpRuntimes(server).map(({ label }) => label);
    if (shared.length) copy.append(el("small", "Shared with " + shared.join(", ") + " · Manage project access in Runtime access above"));
    const matrix = runtimeMatrix(server);
    if (matrix) copy.append(matrix);
    return row;
  }));
  applyHubFilter("mcp");
  restore();
  if (!state.boot.mcp.length) {
    const native = Boolean(state.boot.native);
    container.append(statePanel("empty", "No MCP servers configured",
      "No MCP servers are configured for this workspace. Add a server or browse the catalog for supported integrations.",
      native ? "Add server" : "Browse MCP catalog",
      () => native ? mcpDialog() : showMcpCatalog(true), { id: "mcp-empty" }));
  }
}

const oauthPolls = new Map();

function stopOAuth(name) {
  const flow = oauthPolls.get(name);
  if (!flow) return;
  clearTimeout(flow.timer);
  oauthPolls.delete(name);
  if (flow.address?.isConnected && $("dialog").open) $("dialog").close();
}

async function oauthConnect({ name }) {
  if (oauthPolls.has(name)) return;
  const flow = {};
  oauthPolls.set(name, flow);
  const current = () => oauthPolls.get(name) === flow;
  const finish = async (message, severity = "warning") => {
    if (!current()) return;
    stopOAuth(name);
    notice(message, severity);
    await reloadBoot().catch((error) => notice(error.message));
  };
  renderServers();
  syncControls();
  try {
    const result = await request("/api/mcp/oauth/start", "POST", { name });
    if (!current()) return;
    if (result.supported === false) {
      return finish(`${name} did not advertise OAuth. It may allow anonymous access or require an API key or bearer token.`, "info");
    }
    if (result.connected) return finish(`${name} is connected.`, "success");
    if (!result.opened) {
      flow.address = el("code", result.authorizationUrl);
      modal(`Connect ${name}`, "Done", () => {}, [
        el("p", "Open this address in your browser to authorize Code Penguin."),
        flow.address, copyButton(result.authorizationUrl),
      ]);
      $("cancel").hidden = true;
    } else notice("Complete sign-in in your browser. This list will update automatically.", "info");
    const expires = Date.now() + 10 * 60_000;
    async function poll() {
      if (!current()) return;
      if (Date.now() >= expires) return finish(`Sign-in for ${name} timed out. Start again to retry.`);
      try {
        const status = await request(`/api/mcp/oauth/status?name=${encodeURIComponent(name)}`);
        if (status.connected) return finish(`${name} is connected.`, "success");
      } catch (error) {
        return finish(error.message || `Could not check sign-in for ${name}. Try again.`);
      }
      if (current()) flow.timer = setTimeout(poll, 2000);
    }
    flow.timer = setTimeout(poll, 1500);
  } catch (error) {
    const message = /protected resource metadata.*HTTP (404|405)|did not advertise/i.test(error.message)
      ? `${name} did not advertise usable OAuth metadata. Check the URL or configure an API key or bearer token.`
      : error.message;
    const needsClient = current() && error.code === "oauth_client_required";
    await finish(message);
    if (needsClient && !$("dialog").open && !$("mcp").hidden) {
      const server = state.boot.mcp.find(item => item.name === name);
      if (server && (server.custom || ["global", "project"].includes(server.scope))) {
        mcpDialog(server);
        $("dialog").querySelector("[name=oauthClientId]")?.focus();
      }
    }
  }
}

async function oauthDisconnect({ name }) {
  stopOAuth(name);
  try {
    const result = await request(`/api/mcp/oauth?name=${encodeURIComponent(name)}`, "DELETE");
    savedNotice(`${name} was disconnected.`, result);
    await reloadBoot();
  } catch (error) { notice(error.message); }
}

function importSkill() {
  const path = field("SKILL.md or skill folder", "path", "", { required: true });
  modal("Import skill", "Preview skill", async (form) => {
    const selected = form.get("path").trim();
    const { skill, revision } = await request("/api/skills/import", "POST", { path: selected, preview: true });
    const fields = [el("h3", skill.name)];
    if (skill.description) fields.push(el("p", skill.description, "muted"));
    if (skill.tags.length) fields.push(el("p", skill.tags.join(", "), "muted"));
    fields.push(markdown(skill.instructions));
    modal("Review skill", "Import and enable", async () => {
      const result = await request("/api/skills/import", "POST", { path: selected, revision });
      await reloadBoot();
      savedNotice(`Imported ${skill.name}.`, result);
    }, fields, "Enabled skills guide the agent on each run.");
    return false;
  }, [path, ...browsePath(path.lastElementChild, [["file", "Choose SKILL.md…"], ["folder", "Choose folder…"]])],
  "Penguin imports the instructions from SKILL.md. Folder resources stay on disk.");
}

const hookEvents = [
  ["session_start", "Session starts"], ["agent_start", "Agent starts"], ["agent_end", "Agent ends"],
  ["tool_start", "Tool starts"], ["pre_tool", "Before tool execution"], ["post_tool", "After tool execution"],
  ["tool_end", "Tool ends"], ["approval_request", "Approval requested"], ["stop", "Run ends"],
  ["compact", "Context is compacted"],
];

function renderHooks() {
  const container = $("hooks-list");
  const empty = $("hooks-empty");
  const hooks = state.boot.hooks ?? [];
  const labels = new Map(hookEvents);
  const projectId = activeProject()?.id;
  const rows = hooks.map(hook => {
    const when = labels.get(hook.event) ?? hook.event;
    // A named hook shows its name; the event moves into the description, so several hooks of one event stay apart.
    const title = hook.name || when;
    const source = hook.scope === "plugin" ? "Plugin · " + hook.source : hook.source;
    const description = [hook.name && when, hook.claudeEvent, hook.matcher && "Matches " + hook.matcher,
      (hook.timeoutMs ?? 5000) + " ms timeout"].filter(Boolean).join(" · ");
    const actions = [];
    if (hook.editable) {
      const path = "/api/hooks/" + encodeURIComponent(hook.id) + "?projectId=" + encodeURIComponent(projectId ?? "");
      const open = async remove => {
        try {
          const { hook: detail } = await request(path);
          if (projectId !== activeProject()?.id || $("dialog").open) return;
          if (!remove) return hookDialog(detail);
          modal("Remove hook?", "Remove hook", async () => {
            await request(path, "DELETE");
            await reloadBoot();
          }, [el("pre", detail.command)], title + " · " + source);
        } catch (error) { notice(error.message); }
      };
      actions.push(editorButton("Edit", () => open(false)), editorButton("Remove", () => open(true), "danger"));
    }
    if (hook.status === "needs-trust") actions.push(editorButton("Review trust", manageTrust));
    const row = record(title, description, actions);
    row.dataset.integrationStatus = hook.status;
    row.dataset.integration = hook.id;
    row.dataset.hookScope = hook.scope;
    const copy = row.firstElementChild;
    copy.querySelector("h3").append(el("span", source, "mcp-scope"), statusChip(hook.status, hook.reason));
    if (hook.reasonLabel && !hook.enabled) copy.append(el("small", hook.reasonLabel));
    if (hook.editable) {
      // Lists never carry commands (they can hold secrets): load it only when asked.
      const details = el("details", undefined, "hook-command");
      const command = el("pre", "Loading…");
      details.append(el("summary", "Show command"), command);
      details.ontoggle = async () => {
        if (!details.open || details.dataset.loaded) return;
        try {
          const { hook: detail } = await request("/api/hooks/" + encodeURIComponent(hook.id) + "?projectId=" + encodeURIComponent(projectId ?? ""));
          command.textContent = detail.command;
          details.dataset.loaded = "true";
        } catch (error) { command.textContent = error.message; }
      };
      copy.append(details);
    }
    if (hook.toggleable && projectId) copy.append(projectSwitch(hook.id, title + " · " + source, hook.enabled));
    return row;
  });
  container.replaceChildren(...rows);
  applyHubFilter("hooks");
  empty.hidden = hooks.length > 0;
  if (!hooks.length) {
    empty.replaceChildren(statePanel("empty", "No hooks configured",
      "Add a hook and choose when it runs, such as when a tool starts or asks for approval.",
      "Add hook", () => hookDialog(), { disabled: !state.boot?.native, disabledTitle: "Available in the desktop app." }));
  } else empty.replaceChildren();
}

function hookDialog(item) {
  const event = field("Run when", "event", item?.event ?? "pre_tool", { choices: hookEvents });
  const command = field("Shell command", "command", item?.command, { required: true, multiline: true });
  const name = field("Name (optional)", "name", item?.name, { placeholder: "Block shell commands in tests" });
  name.lastElementChild.maxLength = 80;
  const matcher = field("Matcher (optional regex)", "matcher", item?.matcher);
  const timeout = field("Timeout (ms)", "timeoutMs", item?.timeoutMs ?? 5000, { type: "number", required: true, min: 50, max: 60000 });
  const projectId = activeProject()?.id;
  const scope = el("fieldset", undefined, "hook-scope");
  scope.append(el("legend", "Run in"));
  const hint = el("p", undefined, "muted");
  const hasFolder = Boolean(activeProject()?.workspace);
  const selected = item?.scope ?? (hasFolder ? "project" : "global");
  for (const [value, label] of [["project", "This project"], ["global", "All projects"]]) {
    const option = el("label");
    const input = el("input");
    input.type = "radio";
    input.name = "scope";
    input.value = value;
    input.checked = value === selected;
    input.disabled = value === "project" ? !hasFolder : item?.scope === "project" && !state.boot.trust?.trusted;
    input.onchange = () => {
      hint.textContent = value === "global" ? "Runs in all projects, including untrusted folders."
        : state.boot.trust?.trusted ? "Saved in this project’s .penguin/settings.json."
        : "This hook stays inactive until you trust this folder.";
    };
    if (input.checked) input.onchange();
    option.append(input, label);
    scope.append(option);
  }
  modal(item ? "Edit hook" : "Add hook", "Save hook", async form => {
    if (projectId !== activeProject()?.id) throw new Error("Project changed. Open the hook again.");
    await request(item ? "/api/hooks/" + encodeURIComponent(item.id) : "/api/hooks",
      item ? "PATCH" : "POST", { ...Object.fromEntries(form), projectId });
    await reloadBoot();
  }, [scope, hint, name, event, command, matcher, timeout], "Hooks receive event data as JSON on standard input.");
}

function mcpDialog(item, entry) {
  const name = field("Server name", "name", item?.name ?? entry?.id, { required: true, placeholder: "workspace-tools" });
  name.lastElementChild.readOnly = Boolean(item);
  const transports = [["stdio", "Local process (stdio)"], ["http", "Remote server (HTTP or HTTPS)"]];
  const allowed = entry?.compatibility.transports;
  const install = entry?.installation;
  const transport = field("Connection", "transport", item?.transport ?? allowed?.[0] ?? "stdio",
    { choices: allowed ? transports.filter(([id]) => allowed.includes(id)) : transports });
  const command = field("Executable", "command",
    item?.command ?? install?.command ?? (install?.kind === "npm" ? "npx" : undefined), { placeholder: "/path/to/server" });
  const args = field("Arguments", "args",
    item?.args?.join("\n") ?? (install?.kind === "npm" ? ["-y", install.packageName].join("\n") : undefined),
    { multiline: true, placeholder: "One argument per line" });
  const url = field("Server URL", "url", item?.url ?? install?.url, { type: "url", placeholder: "https://server.example/mcp" });
  const github = (entry?.id ?? item?.catalogId) === "github";
  const methods = github ? httpAuthOptions.map(([id, label]) => [id, id === "bearer" ? "GitHub personal access token" : label]) : httpAuthOptions;
  const hostedAuth = !item && install?.kind === "hosted" ? entry.authentication : undefined;
  const defaultMethod = hostedAuth?.type === "api-key" ? "header" : hostedAuth?.type === "bearer" ? "bearer" : "";
  const header = defaultMethod === "header" && /\bx-api-key\b/i.test(hostedAuth.detail ?? "") ? "x-api-key" : "";
  const authType = field("Authentication", "authType", item?.transport === "http" ? item.authType : defaultMethod, { choices: methods });
  const authHeaderName = field("Header name", "authHeaderName", item?.authHeaderName ?? header, { placeholder: "X-Service-Key" });
  const authEnv = field("Credential environment variable (optional)", "authEnv", item?.authEnv ?? entry?.authentication.environmentVariable, {
    placeholder: "SERVICE_API_KEY", pattern: "[A-Za-z_][A-Za-z0-9_]*",
  });
  const authToken = field("Credential", "authToken", "", { type: "password" });
  const oauthClientId = field("OAuth client ID (optional)", "oauthClientId", item?.oauthClientId ?? "", {
    placeholder: "For servers without dynamic client registration",
  });
  const oauthScopes = field("OAuth scopes (optional)", "oauthScopes", (item?.oauthScopes ?? []).join(" "), {
    placeholder: "Space-separated scopes",
  });
  const githubScopeOptions = [
    ["repo", "repo — grants read and write access to repositories"],
    ["read:org", "read:org — read-only access to organizations and teams"],
    ["read:user", "read:user — read-only access to your user profile"],
    ["user:email", "user:email — read-only access to your email addresses"],
    ["workflow", "workflow — read and write access to GitHub Actions workflows"],
    ["gist", "gist — read and write access to gists"],
  ];
  const scopeBoxes = [];
  const syncScopeBoxes = () => {
    const selected = new Set(oauthScopes.lastElementChild.value.split(/\s+/).filter(Boolean));
    for (const { scope, input } of scopeBoxes) input.checked = selected.has(scope);
  };
  if (github) {
    for (const [scope, label] of githubScopeOptions) {
      const choice = field(label, "", false, { type: "checkbox" });
      const input = choice.lastElementChild;
      input.removeAttribute("name");
      input.value = scope;
      input.dataset.oauthScope = scope;
      input.onchange = () => {
        const tokens = oauthScopes.lastElementChild.value.split(/\s+/).filter(Boolean);
        const next = input.checked
          ? tokens.includes(scope) ? tokens : [...tokens, scope]
          : tokens.filter(token => token !== scope);
        oauthScopes.lastElementChild.value = next.join(" ");
        syncScopeBoxes();
      };
      scopeBoxes.push({ scope, choice, input });
    }
  }
  const scopeGroup = scopeBoxes.length ? el("div") : undefined;
  if (scopeGroup) {
    scopeGroup.append(el("p", "Optional GitHub scopes (unchecked by default)", "muted"),
      ...scopeBoxes.map(({ choice }) => choice));
  }
  const oauthHelp = el("p", "After saving an HTTP server, use “Sign in with browser” if it advertises OAuth. Servers without dynamic client registration may require a public client ID and scopes.", "muted");
  if (["https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com/mcp"].includes(item?.url ?? install?.url)) {
    oauthHelp.textContent = "Leave the client ID blank to sign in with Code Penguin. To use your own GitHub OAuth app, enable Device Flow and enter its public client ID. Never enter a client secret.";
  }
  const shared = sharedMcpRuntimes(item);
  const shares = state.runtimes.filter(runtime => runtime.mcp === "shared-https").map(runtime => {
    const share = field("", "shareWithRuntimes", shared.includes(runtime), { type: "checkbox" });
    share.prepend(el("span"));
    share.lastElementChild.value = runtime.id;
    return { share, runtime };
  });
  const credential = authToken.lastElementChild;
  const help = el("p", undefined, "mcp-auth-help muted");
  help.id = "mcp-auth-help";
  credential.setAttribute("aria-describedby", help.id);
  credential.autocomplete = "new-password";
  const update = () => {
    const http = transport.lastElementChild.value === "http";
    const method = authType.lastElementChild.value;
    const envName = authEnv.lastElementChild.value.trim();
    syncScopeBoxes();
    const saved = item?.hasAuth && item.transport === transport.lastElementChild.value && (http
      ? method === item.authType && url.lastElementChild.value.trim() === item.url &&
        (method !== "header" || authHeaderName.lastElementChild.value.trim() === item.authHeaderName)
      : envName === item.authEnv && command.lastElementChild.value.trim() === item.command &&
        JSON.stringify(args.lastElementChild.value.trim().split("\n").filter(Boolean)) === JSON.stringify(item.args ?? []));
    command.hidden = args.hidden = http;
    url.hidden = !http;
    const serverName = name.lastElementChild.value.trim();
    const canShare = !isReservedOrchestratorName(serverName) &&
      (http ? /^https:\/\//i.test(url.lastElementChild.value.trim()) : command.lastElementChild.value.trim().length > 0);
    for (const { share, runtime } of shares) {
      share.hidden = false;
      share.firstElementChild.textContent = "Share with " + runtime.label + (http ? " (HTTPS only)" : " (local proxy)");
      share.lastElementChild.disabled = !canShare;
    }
    authType.hidden = !http;
    authHeaderName.hidden = !http || method !== "header";
    oauthClientId.hidden = oauthScopes.hidden = !http;
    if (scopeGroup) scopeGroup.hidden = !http;
    oauthHelp.hidden = !http;
    authEnv.hidden = http;
    authToken.hidden = http ? !method : !envName;
    command.lastElementChild.required = !http;
    url.lastElementChild.required = http;
    authEnv.lastElementChild.disabled = http;
    command.lastElementChild.disabled = args.lastElementChild.disabled = http;
    url.lastElementChild.disabled = authType.lastElementChild.disabled = !http;
    authHeaderName.lastElementChild.disabled = authHeaderName.hidden;
    oauthClientId.lastElementChild.disabled = !http;
    oauthScopes.lastElementChild.disabled = !http;
    for (const { input } of scopeBoxes) input.disabled = !http;
    authHeaderName.lastElementChild.required = !authHeaderName.hidden;
    credential.disabled = authToken.hidden;
    credential.required = !credential.disabled && !saved;
    credential.placeholder = saved ? "••••••••" : method === "basic" ? "username:password" : "";
    if (authToken.hidden) {
      help.textContent = item?.hasAuth ? "Saving will remove the stored credential." : http ? "" : "Penguin passes the credential only to this server’s process.";
    } else if (saved) {
      help.textContent = "Leave this blank to keep the saved credential.";
    } else {
      help.textContent = state.boot.keyStorage ? "Penguin encrypts this credential using the system keyring." : "Unlock your system keyring to save a new credential.";
    }
    help.hidden = !help.textContent;
  };
  transport.lastElementChild.onchange = authType.lastElementChild.onchange = () => {
    credential.value = "";
    update();
  };
  for (const input of [name, authEnv, authHeaderName, command, args, url]) input.lastElementChild.oninput = update;
  oauthScopes.lastElementChild.oninput = syncScopeBoxes;
  update();
  modal(item ? "Edit MCP server" : entry ? `Configure ${entry.name}` : "Add MCP server", entry ? "Save disabled server" : "Save server", (form) =>
    save({ ...Object.fromEntries(form), kind: "mcp", disabled: item?.disabled ?? Boolean(entry),
      shareWithRuntimes: form.getAll("shareWithRuntimes"),
      ...(entry ? { catalogId: entry.id } : {}) }),
  [name, transport, command, args, url, authType, authHeaderName, authEnv, authToken,
    oauthClientId, oauthScopes, ...(scopeGroup ? [scopeGroup] : []), oauthHelp, ...shares.map(({ share }) => share), help],
  entry ? "Available in all projects. Enable this server and grant access per project when ready."
    : !item ? "Available in all projects, enabled here. Enable it in other projects from their settings."
    : item.scope === "global" ? "Changing this definition affects every project that uses it." : undefined);
  (item ? transport : name).lastElementChild.focus();
}

function renderAgents() {
  const running = [...state.agents.values()];
  const live = $("agent-live");
  live.replaceChildren(...running.map((agent) => agentRow(agent, true)));
  $("agent-history").replaceChildren(...state.agentHistory.map((agent) => agentRow(agent)));
  if (!running.length && !state.agentHistory.length) {
    $("agent-history").append(statePanel("empty", "No delegated tasks yet",
      "Delegated tasks appear here as your chats run.",
      "Start a chat", () => { show("chat"); focusComposer(); }, { id: "agents-empty" }));
  }
}

function agentRow(agent, live = false) {
  const row = el("div", undefined, "record");
  const detail = el("details");
  const name = agent.name ?? agent.agent;
  const ended = agent.success ? "Completed" : agent.status === "stopped" ? "Stopped" : "Unsuccessful";
  detail.append(el("summary", `${name} / ${!live || agent.done ? ended : agent.status === "queued" ? "Queued" : "Running"}`));
  if (agent.prompt) detail.append(el("p", agent.prompt));
  if (agent.output || agent.error || live) {
    const output = el("pre", agent.output || agent.error || agent.partial || "");
    if (live) output.dataset.agentOutput = agent.id;
    output.hidden = !output.textContent;
    detail.append(output);
  }
  if (agent.toolsUsed?.length) detail.append(el("p", agent.toolsUsed.join(", ")));
  for (const event of agent.events ?? []) detail.append(el("pre", event));
  row.append(detail);
  if (agent.session) row.append(button("Open chat", () => openSession(agent.session)));
  return row;
}

async function loadAgents() {
  const projectId = activeProject()?.id;
  if (!state.agentHistory.length && !state.agents.size) {
    $("agent-history").replaceChildren(statePanel("loading", "Loading delegated tasks…", ""));
  }
  try {
    await refreshAgents();
  } catch (error) {
    if (state.view !== "agents" || projectId !== activeProject()?.id) return;
    $("agent-history").replaceChildren(statePanel("error", "Could not load delegated tasks",
      error.message, "Retry", () => void loadAgents()));
  }
}

async function refreshAgents() {
  const projectId = activeProject()?.id;
  const history = projectId ? await request(`/api/agents?projectId=${encodeURIComponent(projectId)}`) : [];
  if (projectId !== activeProject()?.id) return;
  state.agentHistory = history;
  for (const [id, agent] of state.agents) {
    if (agent.done && state.agentHistory.some((item) => item.session === agent.session &&
        item.agent === agent.name && item.output === agent.output)) state.agents.delete(id);
  }
  renderAgents();
}

function setSecretVisibility(field, visible) {
  const input = field.querySelector("input");
  const toggle = field.querySelector("button");
  input.type = visible ? "text" : "password";
  toggle.setAttribute("aria-label", visible ? "Hide value" : "Show value");
  toggle.replaceChildren(icon(visible ? "eye-off" : "eye"));
}

// Read values only at submission. Secret answers never enter the draft or transcript.
function questionField(panel, question) {
  const label = el("label", question.question || question.header || question.id);
  const input = el("input");
  input.type = question.isSecret ? "password" : "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.required = true;
  const options = question.options ?? [];
  if (options.length && !question.isSecret) {
    const group = el("fieldset", undefined, "question-options");
    group.append(el("legend", label.textContent));
    const name = crypto.randomUUID();
    const choices = options.map(option => {
      const row = el("label");
      const choice = el("input");
      choice.type = question.multiSelect ? "checkbox" : "radio";
      choice.name = name;
      choice.value = option.label;
      const copy = el("span", option.label);
      if (option.description) copy.append(el("small", option.description, "muted"));
      row.append(choice, copy);
      group.append(row);
      return choice;
    });
    const other = question.isOther || question.multiSelect !== undefined;
    input.placeholder = "Other";
    input.ariaLabel = "Other";
    if (other) group.append(input);
    const answers = () => [...choices.filter(item => item.checked).map(item => item.value),
      ...(input.value.trim() ? [input.value.trim()] : [])];
    function validate() {
      input.required = false;
      choices[0].setCustomValidity(answers().length ? "" : "Choose an answer.");
    }
    for (const choice of choices) choice.onchange = () => {
      if (!question.multiSelect) input.value = "";
      validate();
    };
    input.oninput = () => {
      if (!question.multiSelect && input.value.trim()) for (const choice of choices) choice.checked = false;
      validate();
    };
    validate();
    panel.append(group);
    return answers;
  }
  if (question.isSecret) {
    const field = el("div", undefined, "secret-field");
    input.id = "secret-" + crypto.randomUUID();
    label.htmlFor = input.id;
    const toggle = button("", () => {
      const { selectionStart, selectionEnd, selectionDirection } = input;
      setSecretVisibility(field, input.type === "password");
      input.focus({ preventScroll: true });
      input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    }, "secret-toggle");
    // A form can ask for several secrets, so each eye names its own.
    label.id = input.id + "-label";
    toggle.setAttribute("aria-describedby", label.id);
    field.append(input, toggle);
    setSecretVisibility(field, false);
    panel.append(label, field);
  } else {
    label.append(input);
    panel.append(label);
  }
  return () => [input.value];
}

function schemaField(panel, key, field, required) {
  const label = el("label", (field.title || key) + (required ? " *" : ""));
  if (field.description) label.append(el("small", field.description));
  const multiple = field.type === "array";
  const schema = multiple ? field.items : field;
  const options = schema?.enum?.map((value, i) => ({ value, name: schema.enumNames?.[i] ?? String(value) }))
    ?? (schema?.oneOf ?? schema?.anyOf)?.map((item) => ({ value: item.const, name: item.title ?? String(item.const) }))
    ?? (field.type === "boolean" ? [{ value: true, name: "Yes" }, { value: false, name: "No" }] : null);
  const control = el(options ? "select" : "input");
  control.required = required;
  label.append(control);
  panel.append(label);
  if (options) {
    control.multiple = multiple;
    if (!multiple) control.add(new Option("Choose a value", ""));
    for (const [index, option] of options.entries()) {
      const selected = multiple ? Array.isArray(field.default) && field.default.includes(option.value) : field.default === option.value;
      control.add(new Option(option.name, String(index), false, Boolean(selected)));
    }
    const values = () => Array.from(control.selectedOptions, ({ value }) => options[value]?.value);
    if (multiple) control.onchange = () => {
      const count = values().length;
      control.setCustomValidity((count && count < field.minItems) || count > field.maxItems ? "Check the number of choices." : "");
    };
    if (multiple) control.onchange();
    return () => {
      const selected = values();
      return multiple ? selected.length ? selected : undefined : selected[0];
    };
  }
  if (field.type === "number" || field.type === "integer") {
    control.type = "number";
    control.step = field.type === "integer" ? "1" : "any";
    if (field.minimum !== undefined) control.min = field.minimum;
    if (field.maximum !== undefined) control.max = field.maximum;
  } else if (field.type === "string") {
    control.type = field.format === "email" ? "email" : field.format === "uri" ? "url" : field.format === "date" ? "date" : "text";
    if (Number.isInteger(field.minLength) && field.minLength >= 0) control.minLength = field.minLength;
    if (Number.isInteger(field.maxLength) && field.maxLength >= 0) control.maxLength = field.maxLength;
  } else throw new Error("Unsupported field: " + key);
  control.value = field.default ?? "";
  return () => control.value === "" ? undefined : control.type === "number" ? control.valueAsNumber : control.value;
}

let inboxItems = [];
let inboxGeneration = 0;
let inboxAllowAfter = 0;
let chatDecisionAfter = 0;
const inbox = $("approval-inbox");

function updateApprovalMeta(panel, data) {
  const batch = panel.querySelector(".approval-batch");
  batch.textContent = data.batchCount > 1 ? data.batchIndex + " of " + data.batchCount : "";
}

const pollErrors = new Map();
const deciding = new Set();

function clearPollError(key) {
  const message = pollErrors.get(key);
  if (!message) return;
  pollErrors.delete(key);
  if ($("approval-feedback").textContent === message) $("approval-feedback").textContent = "";
  if ($("alert").firstElementChild.textContent === message) $("alert").hidden = true;
}

function pollError(key, message) {
  if (pollErrors.get(key) === message) return;
  pollErrors.set(key, message);
  if (inbox.open) $("approval-feedback").textContent = message;
  else notice(message);
}

function renderInbox(advance = false) {
  const count = inboxItems.length;
  updateRunCount("approval-count", count);
  $("approval-inbox-open").hidden = !count;
  $("approval-inbox-open").setAttribute("aria-label", "Approval inbox · " + count + " pending");
  const list = $("approval-list");
  const focused = document.activeElement;
  let panelsChanged = advance;
  for (const panel of list.querySelectorAll(".approval")) {
    if (!inboxItems.some(item => item.id === panel.dataset.requestId)) {
      panel.remove();
      panelsChanged = true;
    }
  }
  // Retain pending forms across Escape and reopen, including unsent answers.
  if (!inbox.open) return;
  if (!count) {
    if (!list.childElementCount) list.append(el("p", "No pending approvals.", "muted"));
    if (advance || !focused.isConnected || focused === document.body) $("approval-inbox-close").focus();
    return;
  }
  list.querySelector(":scope > p")?.remove();
  for (const data of inboxItems) {
    const panel = list.querySelector('[data-request-id="' + CSS.escape(data.id) + '"]');
    if (panel) updateApprovalMeta(panel, data);
    else {
      list.append(approve(data, runs.get(data.runId) ?? { id: data.runId }, removeInboxItem, true));
      panelsChanged = true;
    }
  }
  // The dialog can recenter every card under the pointer when the list changes.
  if (panelsChanged) inboxAllowAfter = performance.now() + 500;
  updateTimers();
  if (advance) {
    const panel = list.querySelector(".approval");
    const control = panel.querySelector('[data-action="deny"]:enabled') ?? panel.querySelector(".approval-links button");
    control.focus();
    panel.scrollIntoView({ block: "nearest" });
  } else if (!focused.isConnected) $("approval-inbox-close").focus();
}

function removeInboxItem(id) {
  inboxGeneration++;
  inboxItems = inboxItems.filter(item => item.id !== id);
  const focused = document.activeElement;
  renderInbox(deciding.has(id) && (focused === document.body || focused.closest(".approval")?.dataset.requestId === id));
}

function syncRestoredApprovals(view, items) {
  const countChanged = view.pendingApprovals !== items.length;
  for (const [id, entry] of view.approvals) {
    if (!items.some(item => item.id === id)) {
      entry.panel.remove();
      view.approvals.delete(id);
    }
  }
  for (const data of items) {
    if (view.approvals.has(data.id)) continue;
    const panel = approve(data, view, removeInboxItem);
    view.approval.append(panel);
    view.approvals.set(data.id, { panel });
  }
  view.pendingApprovals = items.length;
  if (countChanged) {
    restoredStatus(view);
    renderSessions();
  }
}

async function refreshInbox() {
  const generation = ++inboxGeneration;
  try {
    const { approvals, now } = await request("/api/approvals", "GET", undefined, false, AbortSignal.timeout(8000));
    if (generation !== inboxGeneration) return;
    if (now) clockOffset = now - Date.now();
    inboxItems = approvals;
    for (const view of runs.values()) {
      if (view.restored) {
        const pending = approvals.filter(item => item.runId === view.id);
        if (pending.length || view.approvals.size) syncRestoredApprovals(view, pending);
      }
      for (const data of approvals) {
        const panel = view.approvals.get(data.id)?.panel;
        if (panel) updateApprovalMeta(panel, data);
      }
    }
    renderInbox();
    updateTimers();
    clearPollError("approvals");
  } catch (error) {
    if (generation === inboxGeneration) pollError("approvals", "Could not load approvals. " + error.message);
  }
}

$("approval-inbox-open").onclick = () => {
  workbench.exitBrowserFullscreen();
  $("approval-feedback").textContent = pollErrors.get("approvals") ?? pollErrors.get("runs") ?? "";
  inbox.showModal();
  renderInbox(true);
  void refreshInbox();
};
$("approval-inbox-close").onclick = () => inbox.close();
inbox.addEventListener("close", () => {
  // Native dialog focus restoration fails if the last decision hid the opener.
  if (document.activeElement !== document.body) return;
  if (!$("approval-inbox-open").hidden) $("approval-inbox-open").focus();
  else if (state.view === "chat") focusComposer();
  else $("run-cockpit-open").focus();
});

function approvalPanels(view, id) {
  return [runs.get(view.id)?.approvals.get(id)?.panel,
    $("approval-list").querySelector('[data-request-id="' + CSS.escape(id) + '"]')].filter(Boolean);
}

function approve(data, view, expired, inInbox = false) {
  if (!inInbox && view === currentView && state.view === "chat" && document.querySelector("main").inert) {
    // A click aimed at the drawer must not decide any newly exposed request.
    chatDecisionAfter = performance.now() + 500;
    workbench.dismissOverlay();
    closeSidebar();
  }
  const panel = el("form", undefined, "approval");
  panel.dataset.requestId = data.id;
  panel.dataset.runId = view.id;
  const meta = el("div", undefined, "approval-meta");
  meta.append(el("span", undefined, "approval-batch"));
  if (Number.isFinite(data.expiresAt)) {
    const countdown = el("span", undefined, "approval-countdown");
    countdown.dataset.expiresAt = data.expiresAt;
    countdown.dataset.duration = Math.max(1000, data.expiresAt - (Number.isFinite(data.createdAt) ? data.createdAt : Date.now() + clockOffset));
    meta.append(countdown);
  }
  if (inInbox) panel.append(el("strong", runTitle(runSummaries.find(run => run.id === view.id) ?? data)));
  panel.append(meta);
  updateApprovalMeta(panel, data);
  panel.autocomplete = "off";
  panel.dataset.kind = data.kind ?? "approval";
  const fields = new Map();
  const input = data.kind === "input";
  const elicitation = data.kind === "elicitation";
  const gitAction = ["git_commit", "git_push", "git_pull_request"].includes(data.tool);
  const remember = !gitAction && data.kind === "permission";
  const args = data.args ?? {};
  const urlMode = elicitation && args.mode === "url";
  const gitTitle = gitAction && { git_commit: "Commit changes?", git_push: "Push branch?", git_pull_request: "Open pull request?" }[data.tool];
  panel.append(el("h3", gitTitle || (input ? data.tool : elicitation ? "Request from " + (args.serverName || data.tool) : `Allow ${data.tool}?`)));
  if (data.reason) panel.append(el("p", data.reason));
  const risk = data.risk;
  // Only the live chat can show the original arguments. Replayed cards are redacted too.
  const hiddenContent = risk?.signals?.includes("hidden-content");
  const denyOnly = hiddenContent && (inInbox || data.redacted || data.truncated);
  if (risk) {
    const badge = el("strong", formatModelName(risk.level) + " risk · " + risk.summary, "approval-risk");
    badge.dataset.level = risk.level;
    panel.append(badge);
    if (risk.command) panel.append(el("pre", [risk.cwd, "$ " + risk.command].filter(Boolean).join("\n"), "approval-command"));
    if (risk.paths?.length) panel.append(el("p", risk.paths.join(", ") + (risk.pathsTruncated ? " …" : "")));
    if (risk.diffStat) {
      const { files, additions, deletions } = risk.diffStat;
      panel.append(el("p", files + " files · +" + additions + (deletions == null ? "" : " / −" + deletions)));
    }
  } else if (data.summary) panel.append(el("p", data.summary));
  if (data.truncated || risk?.pathsTruncated) {
    panel.append(el("small", (data.redacted ? "Redacted · " : "") + "Some details were truncated.", "muted"));
  } else if (data.redacted) panel.append(el("small", "Sensitive values are redacted.", "muted"));
  let valid = !denyOnly;
  try {
    if (input) {
      if (!Array.isArray(args.questions) || !args.questions.length) throw new Error("Missing questions.");
      for (const q of args.questions) fields.set(q.id, questionField(panel, q));
    } else if (gitAction && !hiddenContent) {
      if (data.tool === "git_commit" && args.stat && Array.isArray(args.files)) {
        const { files, additions, deletions } = args.stat;
        if (args.branch) panel.append(el("strong", "Branch · " + args.branch));
        panel.append(el("pre", args.message, "approval-command"),
          el("strong", files + (files === 1 ? " file" : " files") + " · +" + additions + " / −" + deletions),
          el("pre", args.files.map(file => file.status + "  " + file.path).join("\n")));
        if (files > args.files.length) panel.append(el("small", "Showing the first " + args.files.length + " files.", "muted"));
      } else {
        if (data.tool !== "git_commit") {
          panel.append(el("p", "This shares work outside your computer. Check the destination before allowing it.", "approval-warning"));
          const push = data.tool === "git_push";
          const destination = [args.remote, push ? args.remoteBranch : args.base].filter(Boolean).join("/");
          panel.append(el("strong", [args.head ?? args.branch, destination].filter(Boolean).join(" → ")));
          const description = push ? [args.url, Number.isInteger(args.ahead) && args.ahead + (args.ahead === 1 ? " commit ahead" : " commits ahead"),
            (args.setsUpstream || args.setUpstream) && "Set upstream"] : [args.title, args.body, args.compareUrl];
          panel.append(el("pre", description.filter(Boolean).join("\n"), "approval-command"));
        }
        const details = el("details", undefined, "approval-raw");
        details.open = data.tool === "git_commit";
        details.append(el("summary", "Show arguments"), el("pre", pretty(args)));
        panel.append(details);
      }
    } else if (urlMode) {
      const url = new URL(args.url);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Unsafe request URL.");
      panel.append(el("p", "Check the destination before opening it in your browser."), el("code", url.href),
        button("Copy URL", () => navigator.clipboard.writeText(url.href).catch(() => notice("Could not copy the URL."))));
    } else if (elicitation) {
      const schema = args.requestedSchema;
      if (schema?.type !== "object" || !schema.properties) throw new Error("Unsupported request form.");
      for (const [key, field] of Object.entries(schema.properties)) {
        fields.set(key, schemaField(panel, key, field, schema.required?.includes(key) ?? false));
      }
    } else {
      // Only preview live input. Fold the raw arguments once the preview
      // already shows every one of them unchanged.
      const shown = new Set();
      if (!inInbox && !data.redacted && !data.truncated) {
        if (risk?.command && risk.command === args.command) shown.add("command");
        if (risk?.cwd && risk.command) for (const key of ["cwd", "workdir"]) if (args[key] === risk.cwd) shown.add(key);
        if (!risk?.pathsTruncated) for (const key of ["path", "filePath"]) if (risk?.paths?.includes(args[key])) shown.add(key);
        const diff = typeof args.patch === "string" ? args.patch :
          typeof args.oldString === "string" && typeof args.newString === "string"
            ? "-" + args.oldString.replaceAll("\n", "\n-") + "\n+" + args.newString.replaceAll("\n", "\n+") : "";
        if (diff && diff.length <= 48000) {
          const preview = el("pre", undefined, "approval-diff");
          preview.append(codeLines(diff, "diff", "diff"));
          panel.append(preview);
          for (const key of typeof args.patch === "string" ? ["patch"] : ["oldString", "newString"]) shown.add(key);
        }
        if (!risk?.command && typeof args.command === "string") {
          panel.append(el("pre", args.command, "approval-command"));
          shown.add("command");
        }
      }
      const raw = el("pre", pretty(args), "approval-arguments");
      const keys = Object.keys(args);
      if (keys.length && !hiddenContent && keys.every(key => shown.has(key))) {
        const details = el("details", undefined, "approval-raw");
        details.append(el("summary", "Show arguments"), raw);
        panel.append(details);
      } else panel.append(raw);
    }
  } catch (error) {
    valid = false;
    panel.append(el("p", error.message));
  }
  const controls = el("div", undefined, "row-actions");
  const instruction = el("input", undefined, "approval-instruction");
  instruction.name = "instruction";
  instruction.placeholder = data.requester
    ? "Deny with instruction for the lead agent (optional)"
    : "Deny with instruction (optional)";
  instruction.setAttribute("aria-label", instruction.placeholder);
  instruction.maxLength = 32768;
  if (!input && !elicitation && !denyOnly) {
    instruction.oninput = () => {
      const deny = controls.querySelector('[data-action="deny"]');
      if (deny) deny.textContent = instruction.value.trim() ? "Deny with instruction" : "Deny";
    };
    panel.append(instruction);
    if (data.requester) {
      panel.append(el("small", `The ${data.requester} requested approval. Your instruction goes only to the lead agent.`, "muted"));
    }
  }
  if (hiddenContent) {
    const warning = el("p", inInbox ? "Part of this command is hidden - review it in the chat."
      : denyOnly ? "Part of this command is hidden. You can only deny this request."
        : "The command preview is incomplete. Review the full arguments above before allowing it.", "approval-warning");
    warning.setAttribute("role", "alert");
    panel.append(warning);
  }
  const failure = el("p", undefined, "approval-error");
  failure.setAttribute("role", "alert");
  async function decide(allow, rememberChoice = remember, focusedShortcut = false) {
    if (!inInbox && performance.now() < chatDecisionAfter) return;
    if (inInbox && allow && !focusedShortcut && performance.now() < inboxAllowAfter) return;
    if (deciding.has(data.id) || panel.hidden || allow && (!valid || !panel.reportValidity())) return;
    const payload = { id: data.id, runId: view.id, allow, remember: allow && Boolean(rememberChoice) };
    if (allow && (input || elicitation && !urlMode)) {
      payload[input ? "answers" : "content"] = Object.fromEntries(Array.from(fields, ([key, read]) => [key, read()]));
    }
    const returnToPrompt = !inInbox && controls.contains(document.activeElement);
    deciding.add(data.id);
    for (const copy of approvalPanels(view, data.id)) {
      for (const field of copy.querySelectorAll(".secret-field")) setSecretVisibility(field, false);
      for (const control of copy.querySelectorAll(".row-actions button, .secret-toggle")) control.disabled = true;
    }
    try {
      if (!allow && instruction.value.trim()) payload.instruction = instruction.value.trim();
      const decision = await request("/api/approval", "POST", payload);
      if (decision?.instruction?.status === "not_delivered") {
        const message = "Denied. This run could not accept your instruction.";
        if (inbox.open) $("approval-feedback").textContent = message;
        notice(message, "warning");
      }
      removeInboxItem(data.id);
      for (const copy of approvalPanels(view, data.id)) {
        copy.reset();
        copy.hidden = true;
      }
      void refreshInbox();
    } catch (error) {
      if (error.code === "approval_expired") {
        expired(data.id);
        if (inbox.open) $("approval-feedback").textContent = error.message;
        else notice(error.message, "warning");
        void refreshInbox();
      } else {
        for (const copy of approvalPanels(view, data.id)) {
          copy.querySelector(".approval-error").textContent = error.message;
          if (copy.querySelector(".approval-countdown")?.textContent === "Expired") continue;
          for (const control of copy.querySelectorAll(".row-actions button, .secret-toggle")) control.disabled = false;
        }
      }
    } finally {
      deciding.delete(data.id);
      if (returnToPrompt && view === currentView && state.view === "chat" && document.activeElement === document.body &&
          !document.querySelector("dialog[open], :popover-open")) focusComposer({ preventScroll: true });
    }
  }
  const deny = button(input && data.form !== "secrets" ? "Skip" : input || elicitation ? "Decline" : "Deny", () => decide(false, false));
  deny.dataset.action = "deny";
  deny.setAttribute("aria-keyshortcuts", "D");
  controls.append(deny);
  if (valid && !input && !elicitation && !remember && !gitAction && data.canRemember === true) {
    const allowRun = button("Allow for this run", () => decide(true, true));
    allowRun.dataset.action = "allow-run";
    allowRun.title = "Allow the same command, the same file or the same call again during this run. Never saved to disk.";
    controls.append(allowRun);
  }
  if (valid) {
    // A secrets form (request_secret) keeps the answers in Penguin; other questions go to the agent.
    const accept = button(remember ? "Always allow" : input ? (data.form === "secrets" ? "Save securely" : "Send answers") : urlMode ? "Confirm" :
      elicitation ? "Submit" : "Allow once", () => decide(true), "primary");
    accept.dataset.action = remember ? "always-allow" : "allow";
    controls.append(accept);
  }
  const once = controls.querySelector('[data-action="allow"]');
  const always = controls.querySelector('[data-action="always-allow"], [data-action="allow-run"]');
  once?.setAttribute("aria-keyshortcuts", "A");
  always?.setAttribute("aria-keyshortcuts", "Shift+A");
  panel.onkeydown = event => {
    if (event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
        !controls.contains(event.target)) return;
    const key = event.key.toLowerCase();
    const action = key === "a" ? (event.shiftKey ? always : once) : key === "d" && !event.shiftKey ? deny : null;
    if (action && !action.disabled) {
      event.preventDefault();
      // An explicit move to the matching Allow button distinguishes a deliberate
      // shortcut from a second A delivered to the automatically focused Deny.
      void decide(action !== deny, action === always, document.activeElement === action);
    }
  };
  panel.onsubmit = event => event.preventDefault();
  const links = el("div", undefined, "approval-links");
  const target = { approvalId: data.id, runId: view.id, sessionId: data.sessionId ?? view.sessionId, projectId: data.projectId ?? view.projectId };
  if (inInbox) links.append(button("Open chat", () => focusRun(target), "quiet-button"));
  if (!denyOnly) links.append(button("Change permissions for this chat", event => {
    event.stopPropagation();
    void focusRun(target, true);
  }, "quiet-button"));
  if (deciding.has(data.id)) for (const control of controls.children) control.disabled = true;
  panel.append(failure, controls, el("small", "With a decision button focused · " + ["D · " + deny.textContent, once && "A · " + once.textContent,
    always && "Shift+A · " + always.textContent].filter(Boolean).join("   /   "), "muted"), links);
  return panel;
}

async function stream(path, input, event, view) {
  let response;
  try { response = await request(path, "POST", input, true); }
  catch (error) {
    // Retry a lost response only before consuming any stream, with the same
    // idempotency key. A duplicate attaches through the registry instead.
    if (!(error instanceof TypeError) || !input.clientRequestId) throw error;
    response = await request(path, "POST", input, true);
  }
  if (!view) return readEvents(response, event);
  try {
    await readEvents(response, line => {
      event(line);
      if (Number.isInteger(line.seq)) view.lastSeq = line.seq;
    });
  } catch (error) {
    if (!view.id || !(error instanceof TypeError || error instanceof SyntaxError || error.name === "AbortError")) throw error;
  }
  if (view.id && !view.finished) await reattachRun(view, event);
}

// Keep the text node across paints. A snapshot invalidates the entire
// prefix even when more deltas arrive before the next paint, while a
// bounded tail trim only replaces from `dirtyFrom` to the end.
function applyStreamUpdate(current, data) {
  if (typeof data.text === "string") return { value: data.text, replaced: true, dirtyFrom: undefined };
  const delta = typeof data.delta === "string" ? data.delta : "";
  const trim = Number.isInteger(data.trim) && data.trim > 0 ? data.trim : 0;
  if (!trim) return { value: current + delta, replaced: false, dirtyFrom: undefined };
  const cut = Math.max(0, current.length - trim);
  return { value: current.slice(0, cut) + delta, replaced: false, dirtyFrom: cut };
}

async function readEvents(response, event) {
  function deliver(line) {
    const parsed = JSON.parse(line);
    try { event(parsed); }
    catch (error) {
      // A rendering failure cannot be repaired by replaying the same line.
      throw Object.assign(new Error(error.message, { cause: error }), { code: "render_failed" });
    }
  }
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line) deliver(line);
  }
  if (buffer.trim()) deliver(buffer);
}

// A lost transport must never resubmit a prompt. Resume from the last
// processed sequence and use the server's outcome if it finished offline.
async function reattachRun(view, event) {
  const id = view.id;
  const path = "/api/runs/" + encodeURIComponent(id);
  const activeView = () => view.id === id && view.running && !view.finished;
  let delay = 300;
  while (activeView()) {
    view.reconnecting = true;
    clearRetry(view);
    view.status.textContent = "Reconnecting…";
    view.status.dataset.state = "retry";
    const controller = new AbortController();
    // The registry sends a heartbeat every 15 seconds, even during long tools.
    let watchdog;
    function resetWatchdog() {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => controller.abort(), 45000);
    }
    try {
      const { active, run } = await request(path, "GET", undefined, false, AbortSignal.timeout(8000));
      if (!activeView()) return;
      if (!active && !run.reattachable) {
        if (run.outcome?.error) event({ type: "error", data: run.outcome.error });
        if (run.outcome) event({ type: "finished", data: run.outcome, at: run.endedAt });
        return;
      }
      if (!view.sessionId && run.sessionId) event({ type: "session", data: run.sessionId });
      if (run.approvals?.length || view.pendingApprovals) void refreshInbox();
      resetWatchdog();
      const response = await request(path + "/events?after=" + view.lastSeq, "GET", undefined, true, controller.signal);
      await readEvents(response, line => {
        if (!activeView()) return controller.abort();
        resetWatchdog();
        if (line.type === "attached") {
          view.reconnecting = false;
          const { run, replay } = line.data;
          if (replay?.gap && run.approvalIds && !view.restored) {
            for (const id of view.approvals.keys()) {
              if (!run.approvalIds.includes(id)) event({ type: "approval_closed", data: { id, allow: null } });
            }
          }
          if (run.steering !== undefined) {
            view.steer = Boolean(run.steering);
            if (view === currentView) {
              state.steer = view.steer;
              syncControls();
            }
          }
          view.status.textContent = run.pendingApprovals ? "Waiting for approval" : runPhase(run);
          view.status.dataset.state = run.pendingApprovals ? "approval" : "active";
          if (replay?.gap) {
            view.gap = true;
            if (view === currentView) renderRunNote();
          }
          return;
        }
        if (line.seq != null && line.seq <= view.lastSeq) return;
        if (line.type !== "ping") event(line);
        if (Number.isInteger(line.seq)) view.lastSeq = line.seq;
      });
    } catch (error) {
      if (!activeView() || error.code === "run_not_found") return;
      if (error.code === "run_ended" && error.details?.run?.outcome) {
        event({ type: "finished", data: error.details.run.outcome, at: error.details.run.endedAt });
        return;
      }
      const transient = error instanceof TypeError || ["AbortError", "TimeoutError"].includes(error.name) ||
        ["run_ended", "too_many_streams"].includes(error.code);
      if (!transient) throw error;
    } finally {
      clearTimeout(watchdog);
    }
    if (!activeView()) return;
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(5000, delay * 2);
  }
}

// On reload the saved conversation already contains committed messages.
// Listen from the registry snapshot, keeping uncommitted text separate.
async function watchRestored(view) {
  const preview = el("div", undefined, "chat-text restored-response");
  view.preview = preview;
  let text = "";
  let frame;
  let transcriptGeneration = 0;
  function refreshTranscript() {
    if (view !== currentView || !view.sessionId || view.transcriptTimer) return;
    view.transcriptTimer = setTimeout(async () => {
      view.transcriptTimer = null;
      const generation = ++transcriptGeneration;
      try {
        const session = await request("/api/sessions/" + encodeURIComponent(view.sessionId));
        if (generation !== transcriptGeneration || view !== currentView || !view.running || view.finished || !view.restored) return;
        const follow = followingChat($("scroll"));
        state.session = session;
        renderMessages();
        if (follow) $("scroll").scrollTop = $("scroll").scrollHeight;
      } catch (error) { runNotice(view, error.message); }
    }, 350);
  }
  try {
    await reattachRun(view, ({ type, data }) => {
      if (view.retry && !keepsRetry.has(type)) {
        clearRetry(view);
        restoredStatus(view);
      }
      if (type === "run_status" && data.phase === "retry") startRetry(view, requestRetry(data));
      else if (type === "recovery" && isBackoff(data)) startRetry(view, backoffRetry(data));
      else if (type === "background") {
        view.phase = data.action === "waiting" ? backgroundWait : "Waiting for the model…";
        restoredStatus(view);
      } else if (type === "session") {
        view.sessionId = data;
        view.guidance.bind(data);
        void restoreRuns();
      } else if (type === "approval" || type === "approval_closed") {
        void refreshInbox();
        void restoreRuns();
      } else if (type === "guidance") view.guidance.event(data);
      else if (type === "steer_ready" || type === "steer_closed") {
        view.steer = type === "steer_ready";
        if (view === currentView) {
          state.steer = view.steer;
          syncControls();
        }
      } else if (type === "message_delta" || type === "delta") {
        text = type === "delta" ? text + data : applyStreamUpdate(text, data).value;
        if (!frame) frame = requestAnimationFrame(() => {
          frame = null;
          if (!text || !view.running || !view.restored) return;
          preview.textContent = text;
          if (view !== currentView) return;
          const follow = followingChat($("scroll"));
          if (!preview.isConnected) view.messages.append(preview);
          if (follow) $("scroll").scrollTop = $("scroll").scrollHeight;
        });
      } else if (type === "message") {
        if (data.role === "assistant") {
          text = preview.textContent = "";
          preview.remove();
        }
        if (data.guidance?.id) view.guidance.delivered(data.guidance.id);
        refreshTranscript();
      } else if (type === "finished") {
        view.finished = true;
        view.outcome = data;
      }
    });
  } catch (error) { runNotice(view, error.message); }
  finally {
    cancelAnimationFrame(frame);
    if (view.running) void restoreRuns();
  }
}

const permissionPresets = [
  ["read-only", "Read Only", "shield", "Reads only. Writes are blocked by the runtime sandbox."],
  ["workspace-write", "Workspace Write", "edit", "No approvals. Writes stay inside the workspace."],
  ["full-access", "Full Access", "warning", "No sandbox and no routine approval prompts. Penguin keeps core safety guards."],
  ["custom", "Custom", "adjustments", "Use the saved runtime defaults."],
];

function defaultPermissionPreset() {
  const saved = state.boot?.preferences?.defaults?.permissionPreset;
  return permissionPresets.some(([id]) => id === saved) ? saved : "custom";
}

function activePermissionPreset() {
  return pendingHandoff()?.permission || state.permission || state.session?.settings?.permissionPreset || defaultPermissionPreset();
}

function permissionShell(preset) {
  if (preset === "read-only") return "read-only";
  if (preset === "workspace-write") return "workspace-write";
  if (preset === "full-access") return "off";
  return state.boot?.defaults?.customSandbox || state.boot?.preferences?.defaults?.sandbox || state.boot?.defaults?.sandbox || "workspace-write";
}

$("default-permission-preset").onchange = ({ currentTarget: select }) => {
  const prev = defaultPermissionPreset();
  const next = select.value;
  const full = permissionShell(next) === "off";
  const saveDefault = async (confirmed = false) => {
    savingDefaultPermission = true;
    select.disabled = true;
    try {
      await request("/api/preferences", "PUT", {
        kind: "permissionPreset", preset: next, ...(confirmed ? { confirmFullAccess: true } : {}),
      });
      state.boot.preferences.defaults.permissionPreset = next;
      if (runtimeSettings) runtimeSettings.sandbox.permissionPreset = next;
      renderPermission();
      await loadRuntimeSettings().catch((error) => notice(error.message));
    } catch (error) {
      select.value = prev;
      notice(error.message);
    } finally {
      savingDefaultPermission = false;
      syncDefaultPermission();
    }
  };
  if (full && permissionShell(prev) !== "off") {
    // Keep the saved choice visible on every dismissal, including Escape and backdrop clicks.
    select.value = prev;
    modal("Enable Full Access by default?", "Enable Full Access", () => saveDefault(true), [],
      "New chats across all runtimes will start without a sandbox or routine approval prompts. Native Penguin keeps its core safety guards. Existing chats keep their saved permissions.", "any");
    return;
  }
  void saveDefault(false);
};

let permissionSave;

async function persistPermissionPreset(preset, confirmedFullAccess = false) {
  const session = state.session;
  const previous = state.permission;
  state.permission = preset;
  state.permissionConfirmedFullAccess = !session?.id && Boolean(confirmedFullAccess);
  if (!session?.id) return;
  try {
    await request(`/api/sessions/${session.id}/permission`, "PATCH", {
      preset, ...(confirmedFullAccess ? { confirmFullAccess: true } : {}),
    });
    session.settings = { ...session.settings, permissionPreset: preset };
  } catch (error) {
    if (state.session === session) state.permission = previous;
    notice(error.message);
  }
}

function permissionNote(preset) {
  const runtime = activeRuntime();
  if (permissionShell(preset) === "off") {
    switch (runtime) {
      case "codex": return "Codex runs without a sandbox (danger-full-access) and approves tool requests automatically.";
      case "opencode": return "OpenCode keeps its own rules and Penguin allows ACP permission requests automatically. No OS sandbox.";
      case "antigravity": return "Antigravity runs without a sandbox (--dangerously-skip-permissions) and allows ACP tool permissions automatically.";
      case "claude": return "Claude Code bypasses permissions (bypassPermissions). No OS sandbox.";
      default: return "No OS sandbox or routine approval prompts. Sensitive path denials, env scrubbing, dangerous-command blocks, and browser confirmations for sensitive actions stay active.";
    }
  }
  if (runtime === "codex") {
    // Custom resolves to its shell mode, which selects the same Codex profile.
    return permissionShell(preset) === "read-only" ? "Codex sandbox: read-only. Commands see only the project."
      : "Codex sandbox: workspace-write. Commands see and change only the project.";
  }
  if (preset === "custom" && (runtime === "claude" || runtime === "opencode")) {
    return permissionNote(permissionShell(preset));
  }
  // Shell commands of Claude Code, OpenCode and Antigravity run in Penguin's sandbox (PENGUIN_SHELL_RUNTIMES) when it is available.
  const sandboxedShell = preset === "read-only"
    ? "Shell commands run in Penguin’s read-only sandbox without approval. "
    : "Shell commands run in Penguin’s sandbox, limited to the project, without approval. ";
  if (runtime === "opencode") {
    const gate = "OpenCode asks Penguin before each tool. " + sandboxedShell;
    return gate + (preset === "read-only" ? "Plan mode limits files to workspace reads. Fetches need approval."
      : "Build mode allows workspace reads and edits. Fetches and other tools need approval.");
  }
  if (runtime === "claude") {
    const gate = "Penguin checks Claude Code’s can_use_tool requests. " + sandboxedShell;
    return gate + (preset === "read-only" ? "Plan mode blocks edits. Network tools need approval."
      : "Default mode allows workspace reads and edits. Network and MCP tools need approval.");
  }
  if (runtime === "antigravity") {
    if (preset === "custom") return "Antigravity uses its configured permissions.";
    return (preset === "read-only" ? "Antigravity: only read-like tool permissions are allowed. "
      : "Antigravity: tool permissions are limited to the workspace. ") + sandboxedShell.trim();
  }
  const shell = preset === "read-only" ? "Read-only shell" : "Workspace write shell";
  return preset === "custom" ? "Uses permissions.mode and sandbox.mode from configuration."
    : `No approval prompts. Shell isolation: ${shell}.`;
}

function fullAccessWarning() {
  return providerRuntime()
    ? "This turns off shell isolation and routine approval prompts for this chat. Penguin’s core safety guards remain active."
    : `Penguin will run ${runtimeNames[activeRuntime()]} without sandbox or approval restrictions in this chat. ${permissionNote("full-access")}`;
}

function trustDescription(trust) {
  if (!trust?.trusted) return "Untrusted workspace. Project hooks, MCP servers, skills, provider routing and security overrides are disabled.";
  const source = trust.environment ? "The launcher or environment trusts all folders. This cannot be revoked here."
    : trust.source === "parent" ? "Trust inherited from " + trust.folder + "." : "This folder is trusted.";
  return source + " Project hooks, MCP servers, skills, providers and security policies can run or override your settings.";
}

function renderTrust(trust) {
  $("trust-banner").hidden = !trust || trust.trusted;
  $("settings-trust").textContent = trustDescription(trust);
  $("project-trust").textContent = trust?.trusted ? "Trusted" : "Review trust";
  $("project-trust").dataset.trusted = String(Boolean(trust?.trusted));
  $("project-trust").title = trustDescription(trust);
}

async function manageTrust() {
  const project = activeProject();
  const scope = project?.workspace ? "?projectId=" + encodeURIComponent(project.id) : "";
  try {
    const trust = await request("/api/trust" + scope);
    if (project?.id !== activeProject()?.id || $("dialog").open) return;
    renderTrust(trust);
    const workspace = el("strong", trust.workspace);
    workspace.id = "trust-workspace";
    const folders = el("div");
    folders.id = "trusted-folders";
    const fields = [workspace, el("p", trustDescription(trust))];
    const keys = trust.projectSettings?.requiresTrust;
    if (keys?.length) fields.push(el("p", "Project settings that require trust · " + keys.join(", ")));
    if (!trust.trusted) {
      fields.push(field("I trust this folder and its subfolders to run project code.", "trust", false,
        { type: "checkbox", required: true }));
    }
    fields.push(el("h3", "Trusted folders"), folders);
    for (const { path, projectIds } of trust.trustedFolders) {
      const row = el("div", undefined, "trusted-folder");
      row.append(el("span", path));
      folders.append(row);
      if (trust.environment || path === trust.folder && !trust.canRevoke) {
        row.append(el("small", "Managed externally", "muted"));
        continue;
      }
      // The current folder can be trusted again in the reopened dialog.
      // Confirm changes that also affect other workspaces before saving.
      const shared = path !== trust.workspace || projectIds?.length > 1;
      const revoke = button("Revoke", async () => {
        if (shared && !revoke.dataset.confirm) {
          revoke.dataset.confirm = "true";
          revoke.textContent = "Confirm revoke";
          revoke.setAttribute("aria-label", "Confirm revoking trust for " + path + " and all subfolders");
          return;
        }
        for (const control of folders.querySelectorAll("button")) control.disabled = true;
        $("confirm").disabled = true;
        try {
          await request("/api/trust", "PATCH", { path, trusted: false, confirm: true });
          await reloadBoot();
          if (folders.isConnected && $("dialog").open) {
            $("dialog").close();
            await manageTrust();
          }
        } catch (error) {
          $("dialog-error").textContent = error.message;
          $("dialog-error").hidden = false;
        } finally {
          $("confirm").disabled = false;
          for (const control of folders.querySelectorAll("button")) control.disabled = false;
        }
      }, "danger");
      revoke.setAttribute("aria-label", "Revoke trust for " + path);
      row.append(revoke);
    }
    if (!folders.childElementCount) folders.append(el("p", "No saved folders.", "muted"));
    modal("Workspace trust", trust.trusted ? "Done" : "Trust folder", async () => {
      if (trust.trusted) return;
      await request("/api/trust", "PATCH", { path: trust.workspace, trusted: true, confirm: true });
      await reloadBoot();
    }, fields, "Changes apply from the next run. Trusted folders include all their subfolders.");
    $("cancel").hidden = trust.trusted;
  } catch (error) { notice(error.message); }
}

$("review-trust").onclick = $("manage-trust").onclick = manageTrust;

function renderSettingsDanger() {
  const zones = [["security-danger", []], ["advanced-danger", []]].map(([id, rows]) => [$(id), rows]);
  const { trust, native } = state.boot;
  const workspace = activeProject()?.workspace;
  const revoke = settingsUi.danger("Revoke trust for this project", trust?.trusted ? "Project code, hooks and servers stop loading from the next run. This revokes " + (trust.folder ?? workspace) + " and its subfolders."
    : "This project is not trusted.", "Confirm revoke", async () => {
    await request("/api/trust", "PATCH", { path: trust.folder ?? workspace, trusted: false, confirm: true });
    await reloadBoot();
    return "Trust revoked.";
  });
  revoke.start.disabled = !trust?.trusted || !workspace || trust.canRevoke === false;
  describeDisabled(revoke.start, !workspace ? "Select a project folder first." : !trust?.trusted ? "This project is not trusted." : "This folder’s trust is managed outside the app.");
  zones[0][1].push(revoke.row);
  const reset = settingsUi.danger("Reset settings to defaults", "Resets appearance, chat input, desktop notifications, agent behavior and instructions. Providers, keys, integrations, projects and chats are kept.",
    "Reset settings", async () => {
      // Drop waiting autosaves and let sent ones finish, so none can write the old values back.
      await Promise.all([renderAppearance.cancel(), agentForm.cancel(), composerForm.cancel(), notificationForm.cancel(), manualForms.get("prompt-settings").settled()]);
      try {
        await request("/api/preferences", "PUT", { kind: "appearance", theme: "system", accent: "green", systemColor: "penguin", density: "normal", palette: {} });
        await renderAppearance.themes.reset();
        await request("/api/preferences", "PUT", { kind: "composer", enterToSend: "true", duringRunMode: "queue", queueAfterRun: "true" });
        await request("/api/preferences", "PUT", { kind: "notifications" });
        await saveRuntimeSettings("agent", { autonomy: 50, maxConcurrentDelegates: 4, communication: "adaptive", alwaysPlan: false, planComplex: true, clarifyEarly: true,
          implementAfterConfirmation: true, confirmApproach: true, promptMode: "standard", customInstructions: "", workflowInstructions: "" }, { quiet: true });
        // The instructions draft goes with the reset. Other pages are not reset and keep theirs.
        restoreRuntimeForm("prompt-settings")();
      } finally {
        // Show what is stored, also after a partial reset.
        await reloadBoot();
        await loadRuntimeSettings();
      }
      return "Settings were reset.";
    }, { word: "RESET" });
  reset.start.disabled = !native;
  describeDisabled(reset.start, "Available in the desktop app.");
  zones[1][1].push(reset.row);
  for (const [host, rows] of zones) if (!host.querySelector(".armed")) host.replaceChildren(...rows);
}

// An allow-list, so a new preference can never put a secret on the clipboard.
$("copy-settings").onclick = async () => {
  const { appearance, defaults, preferences, version } = state.boot;
  const pick = (source, keys) => Object.fromEntries(keys.filter(key => source?.[key] !== undefined).map(key => [key, source[key]]));
  const data = {
    version, appearance,
    defaults: pick(defaults, ["enterToSend", "duringRunMode", "queueAfterRun", "notifyApprovals", "notifyFinishedRuns", "approvalSound", "autoContinue"]),
    run: pick(preferences.defaults, ["model", "maxTurns", "permissionPreset"]),
    agent: pick(runtimeSettings?.agent, ["autonomy", "maxConcurrentDelegates", "communication", "alwaysPlan", "planComplex", "clarifyEarly", "implementAfterConfirmation", "confirmApproach", "promptMode"]),
    models: profiles().map(profile => ({ provider: profile.label, protocol: profile.protocol, models: profile.models })),
  };
  try {
    await copyText(JSON.stringify(data, null, 2));
    notice("Settings copied without keys, addresses or instructions.", "success");
  } catch { notice("Could not copy the settings.", "warning"); }
};

function openChatPermissions() {
  show("chat");
  const picker = $("permission-picker");
  picker.open = true;
  picker.firstElementChild.focus();
}
$("change-permission").onclick = event => {
  event.stopPropagation();
  openChatPermissions();
};

async function loadEffectivePolicy() {
  const summary = $("effective-policy");
  if (!summary || !state.boot) return;
  const params = new URLSearchParams();
  if (state.session?.id) params.set("session", state.session.id);
  if (activeProject()?.id) params.set("projectId", activeProject().id);
  try {
    const policy = await request("/api/permissions?" + params);
    if (!summary.isConnected) return;
    const { effective, sandbox, rules, trust } = policy;
    const mode = modeOptions.find(([value]) => value === effective.approval)?.[1] ?? effective.approval;
    const policyLabel = value => permissionPresets.find(([id]) => id === value)?.[1] ?? formatModelName(value);
    const text = [policyLabel(policy.preset), effective.policy && effective.policy !== policy.preset && policyLabel(effective.policy), mode, "Shell " + sandbox.effectiveMode,
      "Shell network " + sandbox.effectiveNetwork,
      sandbox.externalMcpEnabled ? "External MCP enabled" : "External MCP blocked",
      rules.rules.length + " rules", trust?.trusted ? "Trusted workspace" : "Untrusted workspace"].filter(Boolean).join(" · ");
    summary.textContent = (policy.preset === activePermissionPreset() ? "Effective policy · " : "Saved policy · ") + text;
    $("settings-permissions").textContent = "This chat · " + text;
  } catch (error) {
    if (!summary.isConnected) return;
    summary.textContent = "Could not read the effective policy. " + error.message;
    $("settings-permissions").textContent = summary.textContent;
  }
}
$("permission-picker").addEventListener("toggle", () => {
  if ($("permission-picker").open) void loadEffectivePolicy();
});

function renderPermission() {
  const active = activePermissionPreset();
  $("ultracode-note").textContent = "Claude plans and runs several agents for larger tasks. Uses your plan limits faster." +
    (active === "read-only" ? " Ultracode stays off under Read Only." : "");
  const picker = $("permission-picker");
  picker.firstElementChild.setAttribute("aria-keyshortcuts", ariaShortcut("cycle"));
  const [, label, symbol, description] = permissionPresets.find(([id]) => id === active) ?? permissionPresets[3];
  $("permission-label").textContent = label;
  picker.firstElementChild.setAttribute("aria-label", "Permissions for this chat: " + label);
  if ($("picker-permission-label")) $("picker-permission-label").textContent = label;
  $("permission-icon").setAttribute("href", `#i-${symbol}`);
  picker.dataset.mode = active;
  picker.dataset.fullAccess = String(permissionShell(active) === "off");
  picker.firstElementChild.title = providerRuntime() ? description : permissionNote(active);

  const apply = (id, confirmedFullAccess = false) => {
    if (pendingHandoff()) pendingHandoff().permission = id;
    else {
      const save = persistPermissionPreset(id, confirmedFullAccess);
      if (state.session?.id) {
        permissionSave = save.finally(() => {
          permissionSave = undefined;
          renderPermission();
        });
      }
    }
    renderPermission();
    picker.firstElementChild.focus();
  };
  const choose = (id) => {
    picker.open = false;
    if (state.busy || state.operation || permissionSave) return;
    const targetSession = state.session;
    const targetRuntime = activeRuntime();
    if (!pendingHandoff() && permissionShell(id) === "off" && permissionShell(active) !== "off") {
      modal("Enable Full Access?", "Enable Full Access", () => {
        if (state.session === targetSession && activeRuntime() === targetRuntime) apply(id, true);
      }, [], fullAccessWarning(), "any");
      return;
    }
    apply(id, permissionShell(id) === "off" && state.permissionConfirmedFullAccess);
  };

  const controls = permissionPresets.filter(([id]) => id === "custom" || runtimeInfo()?.policies.includes(id)).map(([id, label, symbol]) => {
    const control = button("", () => choose(id), "quiet-button");
    control.disabled = state.busy || state.operation || Boolean(permissionSave);
    control.dataset.permission = id;
    control.setAttribute("aria-pressed", String(id === active));
    control.title = providerRuntime() ? permissionPresets.find(([candidate]) => candidate === id)?.[3] ?? "" : permissionNote(id);
    control.append(icon(symbol), label);
    return control;
  });
  const configure = button("Security settings…", openSecuritySettings, "quiet-button permission-configure");
  const note = el("p", permissionNote(active), "permission-note");
  if (permissionShell(active) === "off") note.classList.add("permission-danger");
  const summary = el("strong", "This chat · " + label);
  const lock = el("small", "Change permissions when this run ends or stop it first.", "muted permission-lock");
  const effective = el("p", undefined, "muted");
  effective.id = "effective-policy";
  $("permission-mode").replaceChildren(summary, note, effective, ...controls, lock, configure);
  if (picker.open || state.view === "settings") void loadEffectivePolicy();
  for (const control of controls) describeDisabled(control, permissionSave ? "Saving permissions…" : "Wait for the current operation to finish.");
}

function switchRuntime(next) {
  $("model-search").value = "";
  closeSlash();
  closeMentions();
  const session = state.session;
  const reverting = session?.runtime === next;
  if (!session || pendingHandoff()) {
    const draft = vendorDrafts.get(vendorKey());
    if (draft) vendorDrafts.set(vendorKey(), { model: draft.model, effort: draft.effort });
  }
  if (!session) {
    if (next !== activeRuntime()) state.permissionConfirmedFullAccess = false;
    state.draftRuntime = next;
  }
  else if (reverting) {
    state.catalog = pendingHandoff()?.originalCatalog;
    handoffs.delete(session.id);
  } else {
    const draft = pendingHandoff() ?? { originalCatalog: catalog() };
    draft.runtime = next;
    handoffs.set(session.id, draft);
  }
  renderModel();
  syncControls();
  if (!reverting) void loadRuntimeModels();
  updateCommandHint();
}

$("runtime").onchange = () => {
  const next = $("runtime").value;
  $("runtime").value = activeRuntime();
  if (next !== activeRuntime() && !state.busy && !state.operation && !effort.saving) void switchRuntime(next);
};

$("model-search").oninput = renderModelPicker;
$("model-picker").addEventListener("keydown", event => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const list = event.target === $("model-search") ? $("model-choices") : event.target.closest(".picker-list");
  if (!list) return;
  const options = [...list.querySelectorAll('[role="option"]:enabled')];
  if (!options.length) return;
  event.preventDefault();
  const index = options.indexOf(event.target);
  const next = event.key === "ArrowDown" ? index + 1 : (index <= 0 ? options.length : index) - 1;
  options[next % options.length].focus();
});
$("run-auto").onkeydown = event => {
  if (event.key === "Enter") {
    event.preventDefault();
    if ($("run-auto").reportValidity()) {
      $("model-picker").open = false;
      focusComposer();
    }
  }
};
function openSecuritySettings() {
  $("permission-picker").open = false;
  $("model-picker").open = false;
  show("settings");
  selectSettings("security");
  const select = $("default-permission-preset");
  const target = select.disabled ? $("runtime-sandbox-summary") : select;
  target.focus({ preventScroll: true });
  select.closest(".section-block").scrollIntoView({ block: "nearest" });
}

$("picker-permission").onclick = openSecuritySettings;

$("model-picker").addEventListener("toggle", () => {
  if ($("model-picker").open) {
    fitComposerMenus();
    void loadRuntimeModels();
  }
});

// Each write takes a session lease. Keep rapid model and effort changes in order.
function saveModelSelection(session, selection, draftKey) {
  modelSave = modelSave.then(async () => {
    const saved = await request(`/api/sessions/${session.id}/model-selection`, "PATCH", selection);
    session.settings = { ...session.settings, ...saved };
    if (session.runtimeSegments?.length > 1) {
      const segment = session.runtimeSegments.at(-1);
      segment.settings = { ...segment.settings, ...saved };
    }
    if (draftKey && vendorDrafts.get(draftKey) === selection.runtimeSelection) vendorDrafts.delete(draftKey);
  }).catch(error => {
    if (draftKey && vendorDrafts.get(draftKey) === selection.runtimeSelection) {
      vendorDrafts.delete(draftKey);
      if (state.session === session) renderModel();
    }
    notice(error.message);
  });
  return modelSave;
}

function changeVendorSelection(resetEffort, mode) {
  if (state.busy || state.operation || providerRuntime() || (sessionRuntime() && !state.session)) return;
  const runtime = activeRuntime();
  const key = vendorKey();
  const session = state.session;
  const model = $(runtime + "-model").value;
  const next = { model, effort: resetEffort ? "default" : $(runtime + "-effort").value, ...vendorModes(model) };
  if (mode) {
    if (next[mode]) delete next[mode];
    else next[mode] = true;
  }
  vendorDrafts.set(key, next);
  renderModel();
  if (session?.id && !pendingHandoff()) void saveModelSelection(session, { runtimeSelection: next }, key);
}

for (const select of document.querySelectorAll('.picker-state select[id$="-model"], .picker-state select[id$="-effort"]')) {
  select.onchange = () => changeVendorSelection(select.id.endsWith("-model"));
}
for (const mode of ["fast", "ultracode"]) {
  $("picker-" + mode).onclick = () => changeVendorSelection(false, mode);
}

// Only committed messages enter conversationTurns. Pending sends and failures
// have no event index and stay local to their composer, including new chats.
const failedSends = new Map();

function sameAttachments(left, right) {
  return left.length === right.length && left.every((file, i) => file.id === right[i].id);
}

function removeFailure(failure) {
  failedSends.delete(failure.id);
  discardUnusedPastes();
  failure.node.remove();
  setEmpty(!$("messages").childElementCount);
}

function failedSend(key, id, prompt, attachments, error, draft) {
  const node = el("article", undefined, "message user send-failure");
  const failure = { key, id, prompt, attachments, node };
  failedSends.set(id, failure);
  function recover(action) {
    const targetKey = failure.key;
    if (composerKey() !== targetKey || state.busy || state.operation || state.picking) return;
    const input = $("prompt");
    const sameText = input.value.trim() === prompt;
    const sameFiles = sameAttachments(pendingAttachments(), attachments);
    if (action !== "discard" && ((!sameText && input.value) || (!sameFiles && pendingAttachments().length))) {
      notice("Save or send your current draft before restoring this message.", "warning");
      return;
    }
    if (action !== "discard" || (sameText && sameFiles)) {
      restorePrompt(action === "discard" ? { text: "" } : draft, false);
      input.dispatchEvent(new Event("input"));
    }
    removeFailure(failure);
    if ($("alert").firstElementChild.textContent === error) $("alert").hidden = true;
    focusComposer();
    if (action === "retry") submitDraft();
  }
  const actions = el("div", undefined, "row-actions");
  for (const label of ["Retry", "Edit", "Discard"]) {
    const control = button(label, () => recover(label.toLowerCase()), "quiet-button");
    control.dataset.branchAction = "";
    actions.append(control);
  }
  node.append(el("strong", "Message not sent"), el("p", [prompt, ...attachments.map(file => file.name)].filter(Boolean).join("\n")),
    el("small", error), actions);
  if (key === composerKey()) {
    $("messages").append(node);
    setEmpty(false);
    node.scrollIntoView({ block: "nearest" });
  }
}

async function runChat(prompt, continueSession = false, regenerateAt, confirmed = false, followUp = null) {
  // Wait for pending settings writes to release the session lease.
  if ($("editing-message")) {
    followUp?.restore?.();
    return notice("Finish editing your message first.", "warning");
  }
  const owner = currentView;
  const initialDraft = snapshotPrompt();
  const requestedPreset = activePermissionPreset();
  // Persist only references. Recheck activation and the exact revision at send time.
  let expanded = prompt;
  const references = continueSession ? [] : attachedSkills(followUp?.draft?.context ?? initialDraft.context);
  if (references.length) {
    if (owner.readingSkills) return;
    owner.readingSkills = true;
    try {
      const project = state.session?.projectId ?? activeProject()?.id;
      const unique = [...new Map(references.map(({ skill }) => [skill.id, skill])).values()];
      const details = await Promise.all(unique.map(skill => readSkill(skill.id, project)));
      for (const [index, { skill: detail }] of details.entries()) {
        const skill = unique[index];
        if (detail.state !== "active" || detail.invocation === "explicit" || detail.revision !== skill.revision)
          throw new Error("Skill changed or unavailable. Reattach " + skill.name + " before sending.");
        expanded += "\n\n[Skill: " + detail.id + "]\n" + detail.instructions;
        if (expanded.length > $("prompt").maxLength) throw new Error("Skill instructions exceed the message limit. Remove a skill or shorten your message.");
      }
    } catch (error) {
      followUp?.restore?.();
      return notice(error.message);
    } finally { owner.readingSkills = false; }
  }
  // A retry or queued send can bypass the picker after a reload.
  const savedVendor = !providerRuntime() && vendorSelection();
  if ((savedVendor?.fast || savedVendor?.ultracode) && (!catalog()?.models || catalog().loading))
    await loadRuntimeModels();
  if (permissionSave) await permissionSave;
  await modelSave;
  await effort.savePromise;
  if (followUp) await pluginChange;
  // A rejected change may have restored a more permissive preset.
  if (followUp?.id && guidanceCards.get(followUp.id)?.status !== "queued") return;
  if (owner !== currentView && followUp?.id) return;
  if (owner !== currentView || requestedPreset !== activePermissionPreset()) {
    followUp?.restore?.();
    return;
  }
  if (!continueSession && !followUp && (initialDraft.text !== $("prompt").value || !sameAttachments(contextFiles(initialDraft.context), pendingAttachments()))) {
    return notice("The draft changed while settings were saving. Review it before sending.", "warning");
  }
  const projectId = state.session?.projectId ?? activeProject()?.id;
  if (state.busy || state.operation || state.picking || effort.saving || !projectId) {
    followUp?.restore?.();
    return;
  }
  const runtime = activeRuntime();
  const info = runtimeInfo();
  const handoff = pendingHandoff();
  if (handoff && (continueSession || Number.isInteger(regenerateAt))) {
    followUp?.restore?.();
    return notice("Send a new message to hand off, or switch back to continue this chat.");
  }
  const full = handoff && permissionShell(requestedPreset) === "off";
  const needsDraftConfirm = !state.session && !handoff && permissionShell(requestedPreset) === "off"
    && !state.permissionConfirmedFullAccess && permissionShell(defaultPermissionPreset()) !== "off";
  if ((full || needsDraftConfirm) && !confirmed) {
    if (followUp) {
      followUp.restore();
      return;
    }
    modal("Enable Full Access?", "Enable Full Access", () => {
      if (currentView === owner && activeRuntime() === runtime) void runChat(prompt, false, undefined, true);
    }, [], fullAccessWarning(), "any");
    return;
  }
  const view = currentView;
  const { turns, guidance, timing, status } = view;
  const visible = () => currentView === view;
  const report = text => runNotice(view, text);
  const automatic = $("run-auto").value;
  if (providerRuntime() && !$("run-auto").checkValidity()) {
    followUp?.restore?.();
    return notice("Choose 0–10 automatic continuations.");
  }
  const chatModel = pendingHandoff()?.model ?? (state.session?.id ? savedChatModel(state.session) : state.draftModel);
  const nonProfileSaved = Boolean(chatModel && !profiles().some(({ id }) => id === chatModel.provider));
  const options = providerRuntime() ? {
    ...(nonProfileSaved ? {} : { provider: $("provider").value, model: $("model").value }),
    ...(automatic ? { "auto-continue": automatic } : {}),
  } : {};
  const requestId = crypto.randomUUID();
  const selectionKey = vendorKey();
  const selection = !providerRuntime() && vendorSelection();
  let runtimeSelection = selection ? {
    model: selection.model, ...vendorModes(selection.model, selection), effort: vendorModels().length ? $(runtime + "-effort").value : selection.effort,
  } : undefined;
  if (handoff && !providerRuntime() && !selection)
    runtimeSelection = { model: $(runtime + "-model").value, effort: $(runtime + "-effort").value };
  const chosenReasoning = providerRuntime() ? effort.drafts.get(composerKey()) : undefined;
  const reasoning = providerRuntime()
    ? effort.error ? "default" : effort.data?.modes.includes(chosenReasoning) ? chosenReasoning : undefined : undefined;
  const reasoningKey = composerKey();
  if (handoff && providerRuntime() && options.provider && options.model)
    runtimeSelection = { provider: options.provider, model: options.model, effort: reasoning };
  const permission = full ? "full-access" : requestedPreset;
  const confirmFullAccess = confirmed === true || state.permissionConfirmedFullAccess === true;
  const draft = followUp?.draft ?? { ...initialDraft, text: initialDraft.text || prompt };
  const attachments = continueSession ? [] : contextFiles(draft.context);
  let draftKey = composerKey();
  const inheritDraft = () => {
    const key = view.sessionId;
    if (!key || key === draftKey) return;
    const stashes = promptStashes.get(draftKey);
    if (stashes) {
      promptStashes.set(key, stashes);
      promptStashes.delete(draftKey);
    }
    const context = state.contextDrafts.get(draftKey);
    if (context) state.contextDrafts.set(key, context);
    if (state.drafts.has(draftKey)) {
      state.drafts.set(key, state.drafts.get(draftKey));
      state.drafts.delete(draftKey);
    }
    state.contextDrafts.delete(draftKey);
    for (const failure of failedSends.values()) if (failure.key === draftKey) failure.key = key;
    dictation.moved(draftKey, key);
    draftKey = key;
  };
  state.busy = true;
  state.tracking++;
  const previous = state.session;
  const firstNewEvent = previous?.events?.length ?? 0;
  const regenerating = Number.isInteger(regenerateAt);
  const preview = regenerating ? el("div", undefined, "response-preview") : null;
  if (preview) {
    const anchor = responseNode(regenerateAt);
    if (!anchor) {
      followUp?.restore?.();
      state.busy = false;
      return;
    }
    anchor.after(preview);
  }
  followUp?.commit?.();
  view.sentDraft = continueSession ? null : draft;
  let optimistic;
  if (!continueSession) {
    for (const failure of failedSends.values()) {
      if (failure.key === draftKey && failure.prompt === prompt && sameAttachments(failure.attachments, attachments)) removeFailure(failure);
    }
    optimistic = el("article", undefined, "message user optimistic");
    optimistic.dataset.requestId = requestId;
    optimistic.append(el("div", [prompt, ...attachments.map(file => file.name)].filter(Boolean).join("\n"), "chat-text"),
      el("small", "Sending…", "muted"));
    view.messages.append(optimistic);
    setEmpty(false);
    $("scroll").scrollTop = $("scroll").scrollHeight;
  }
  if (continueSession) {
    const target = regenerating ? responseNode(regenerateAt) : view.messages.querySelector(".chat-turn:last-of-type");
    const footer = target?.querySelector(".run-actions");
    footer?.classList.remove("run-actions");
    footer?.querySelectorAll("[data-run-action]").forEach(control => delete control.dataset.runAction);
  }
  const modelLabel = $("model-label").textContent;
  Object.assign(view, {
    running: true, restored: false, reconnecting: false, gap: false, lastSeq: 0,
    options, session: previous, sessionId: previous?.id, projectId, runtime,
    canPause: false, paused: null, loopGuard: false, id: null, finished: false, completed: false,
    recover: false, steer: false, stopping: false, liveModel: null, pendingApprovals: 0, info: "", error: "", limit: null,
  });
  runs.set(requestId, view);
  outcomes.delete(view.sessionId);
  autoDrafts.delete(view.sessionId);
  $("run-auto").value = "";
  $("alert").hidden = true;
  view.messages.querySelectorAll(":scope > .turn-notice").forEach(node => node.remove());
  renderRunNote();
  function projectControls() {
    if (visible()) {
      state.run = view.id;
      state.steer = view.steer;
      state.liveModel = view.liveModel;
    }
    syncControls();
  }
  const toolCalls = new Map();
  const liveActivities = new Map();
  const runtimeKey = (turnId, id, name) => JSON.stringify([turnId, id, id ? null : name]);
  const runtimeRows = [];
  const pending = new Map();
  let liveGroup;
  function liveActivity(group, action) {
    if (liveGroup !== group) settleActivity(liveGroup);
    liveGroup = group;
    startActivity(group, action);
  }
  let stopped = false;
  function clearApproval(id, allow) {
    const entry = view.approvals.get(id);
    if (!entry) return;
    if (typeof allow === "boolean" && entry.tool && !entry.tool.finished) entry.tool.set(allow ? "Running" : "Denied");
    entry.panel.remove();
    view.approvals.delete(id);
    removeInboxItem(id);
    view.pendingApprovals = view.approvals.size;
    if (!view.pendingApprovals) {
      if (!finished && status.dataset.state === "approval") {
        status.dataset.state = "active";
        status.textContent = allow ? "Running tool…" : "Continuing…";
        if (!entry.tool && liveGroup?.dataset.startedAt) startActivity(liveGroup, "Working…");
      }
      if (visible()) $("guidance").before(view.approval);
      else view.approval.remove();
    }
    renderSessions();
    syncControls();
  }
  let sent = false;
  let finished = false;
  let variantCommitted = false;
  let lastStopReason;
  let runFailed = false;
  let lastRunTiming;
  let runStartedAt;
  let runTick;
  state.liveModel = null;
  renderModel();
  status.textContent = regenerating ? "Regenerating…" : "Starting…";
  status.dataset.state = "active";
  if (!continueSession && !followUp) {
    restorePrompt({ text: "" }, false);
  }
  setEmpty(false);
  syncControls();
  function keepFollowing(change) {
    const scroll = $("scroll");
    const follow = visible() && followingChat(scroll);
    change();
    if (follow) scroll.scrollTop = scroll.scrollHeight;
  }
  const responseBlock = turn => preview ?? turns.assistant(turn, runtime);
  function append(item, turn = turns.resolve()) {
    keepFollowing(() => {
      if (!item) return;
      const block = responseBlock(turn);
      if (item.classList.contains("tool-status")) liveActivity(appendActivity(block, item, el, icon));
      else block.append(item);
    });
  }
  function thinkingLabel(label = "Thinking…") {
    const item = el("span", undefined, "thinking");
    for (const _ of [0, 1, 2]) item.append(el("i"));
    item.append(el("span", label, "thinking-label"));
    return item;
  }
  // The activity shows this label. The response itself stays hidden until it has text.
  function showThinking(entry, label = "Thinking…", action = label) {
    if (!entry || entry.text.trim()) return;
    entry.node.classList.remove("answering");
    keepFollowing(() => liveActivity(openActivity(responseBlock(entry.turn), el, icon, entry.node), action));
    const current = entry.stage.querySelector(".thinking-label");
    if (!current) entry.stage.replaceChildren(thinkingLabel(label));
    else if (current.textContent !== label) current.textContent = label;
  }
  function showAnswer(entry) {
    if (!entry.text.trim()) return;
    keepFollowing(() => {
      entry.node.classList.add("answering");
      settleActivity(liveGroup);
    });
  }
  // Tool argument progress belongs to the latest response in this run.
  const activePending = () => [...pending.values()].at(-1);
  function pendingEntry(id, turnId) {
    let entry = pending.get(id);
    if (!entry) {
      const turn = turns.resolve(turnId);
      const article = el("article", undefined, "assistant-response pending");
      const stage = el("div", undefined, "pending-stage");
      stage.append(thinkingLabel());
      article.append(stage);
      pending.set(id, entry = {
        turn, node: article, stage, details: null,
        text: "", textReplaced: false, textDirtyFrom: undefined, renderedTextLen: 0, textPlainNode: null,
        reasoning: "", reasoningReplaced: false, reasoningDirtyFrom: undefined, renderedReasoningLen: 0, reasoningPlainNode: null,
      });
      append(article, turn);
    }
    return entry;
  }
  // Streaming Markdown is re-parsed from the accumulated text, so coalesce
  // updates instead of doing that work on every provider delta.
  const RENDER_INTERVAL_MS = 80;
  const PLAIN_REASONING_LIMIT = 12_000;
  const PLAIN_ANSWER_LIMIT = 40_000;
  function renderPlainStream(container, text, node, renderedLen, replaced, dirtyFrom) {
    if (!replaced && node && dirtyFrom !== undefined && dirtyFrom <= renderedLen) {
      const cut = Math.max(0, Math.min(dirtyFrom, node.length));
      node.replaceData(cut, node.length - cut, text.slice(cut));
      return node;
    }
    if (!replaced && node && text.length >= renderedLen) {
      node.appendData(text.slice(renderedLen));
      return node;
    }
    node = document.createTextNode(text);
    container.replaceChildren(node);
    return node;
  }
  function renderReasoning(entry) {
    if (!entry.reasoning) {
      entry.details?.closest(".tool-group")?.classList.remove("pending");
      entry.details?.remove();
      entry.details = entry.reasoningPlainNode = null;
      return;
    }
    const plain = entry.reasoning.length > PLAIN_REASONING_LIMIT;
    if (!entry.details) {
      entry.details = reasoningBlock(plain ? "" : entry.reasoning, { streaming: true });
      const group = openActivity(responseBlock(entry.turn), el, icon, entry.node);
      group.classList.add("pending");
      appendReasoning(group, entry.details);
      if (!plain) return;
    }
    const body = entry.details.lastElementChild;
    // Follow new text only while the reader is already at the bottom.
    const follow = body.scrollHeight - body.clientHeight - body.scrollTop <= 8;
    body.classList.toggle("chat-text", plain);
    if (plain) {
      entry.reasoningPlainNode = renderPlainStream(body, entry.reasoning, entry.reasoningPlainNode,
        entry.renderedReasoningLen, entry.reasoningReplaced, entry.reasoningDirtyFrom);
    } else {
      entry.reasoningPlainNode = null;
      body.replaceChildren(...markdown(entry.reasoning).childNodes);
    }
    if (follow) body.scrollTop = body.scrollHeight;
  }
  let renderTimer = 0;
  let lastPaint = 0;
  function scheduleRender() {
    // A plain timer (rather than requestAnimationFrame) also runs when the
    // window is hidden or in a headless test, and 80 ms is smooth enough.
    if (renderTimer) return;
    const wait = Math.max(16, RENDER_INTERVAL_MS - (performance.now() - lastPaint));
    renderTimer = setTimeout(() => {
      renderTimer = 0;
      lastPaint = performance.now();
      const scroll = $("scroll");
      const follow = visible() && followingChat(scroll);
      for (const entry of pending.values()) {
        if (entry.textReplaced || entry.textDirtyFrom !== undefined || entry.text.length !== entry.renderedTextLen) {
          const plain = entry.text.length > PLAIN_ANSWER_LIMIT;
          entry.stage.classList.toggle("chat-text", plain);
          if (plain) {
            entry.textPlainNode = renderPlainStream(entry.stage, entry.text, entry.textPlainNode,
              entry.renderedTextLen, entry.textReplaced, entry.textDirtyFrom);
          } else {
            entry.textPlainNode = null;
            if (entry.text) renderChatContent(entry.stage, entry.text, true, true);
          }
          entry.renderedTextLen = entry.text.length;
          entry.textReplaced = false;
          entry.textDirtyFrom = undefined;
        }
        if (entry.reasoningReplaced || entry.reasoningDirtyFrom !== undefined || entry.reasoning.length !== entry.renderedReasoningLen) {
          renderReasoning(entry);
          entry.renderedReasoningLen = entry.reasoning.length;
          entry.reasoningReplaced = false;
          entry.reasoningDirtyFrom = undefined;
        }
      }
      if (follow) scroll.scrollTop = scroll.scrollHeight;
    }, wait);
  }
  function clearPending() {
    for (const entry of pending.values()) {
      entry.details?.closest(".tool-group")?.classList.remove("pending");
      entry.details?.remove();
      entry.node.remove();
    }
    pending.clear();
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = 0;
    }
  }
  function getTool(call, turn, start = false) {
    let tool = toolCalls.get(call.id);
    if (!tool || tool.turn !== turn || (start && tool.finished)) {
      tool = toolActivity(call, view.activity);
      tool.turn = turn;
      tool.call = call;
      toolCalls.set(call.id, tool);
      append(tool.row, turn);
    }
    return tool;
  }
  const helperTools = new Map();
  view.updateHelper = agent => {
    if (!agent) return;
    const { id, turnId, name } = agent;
    const turn = turns.resolve(turnId);
    const callId = agent.parentToolCallId ?? id;
    const key = runtimeKey(turnId, id);
    // External runtimes use the child ID or its :agent suffix. Native
    // delegates can report a distinct parent tool call.
    const native = toolCalls.get(callId);
    let tool = helperTools.get(key) ?? liveActivities.get(runtimeKey(turnId, id + ":agent"))?.[0]
      ?? liveActivities.get(key)?.[0] ?? liveActivities.get(runtimeKey(turnId, callId))?.[0]
      ?? (native?.turn === turn ? native : undefined);
    if (!tool && info.session === "vendor") {
      tool = toolActivity({ id: callId, name }, view.activity);
      liveActivities.set(runtimeKey(turnId, callId), [tool]);
      runtimeRows.push(tool.row);
      append(tool.row, turn);
    }
    tool ??= getTool({ id: callId, name }, turn);
    helperTools.set(key, tool);
    tool.showHelper(agent);
    tool.finished = agent.status !== "running";
  };
  try {
    if (prompt && !handoff && !regenerating && previous?.title === "New chat" && !transcript(previous.events).length && !previous.renamed) {
      const title = prompt.replace(/\s+/g, " ").slice(0, 80);
      await request(`/api/sessions/${previous.id}`, "PATCH", { title });
      previous.title = title;
      const current = state.sessions.find(({ id }) => id === previous.id);
      if (current) current.title = title;
      renderSessions();
      if (visible()) updateRoute();
    }
    const runPath = regenerating ? `/api/sessions/${previous.id}/regenerate` : "/api/run";
    await stream(runPath, {
      clientRequestId: requestId, prompt: expanded, session: previous?.id, projectId, continueSession, runtime, runtimeSelection,
      ...(attachments.length ? { attachments } : {}),
      ...(reasoning ? { reasoning, persistReasoning: !effort.error } : {}),
      ...(regenerating ? { eventIndex: regenerateAt } : {}),
      permissionPreset: permission,
      ...(confirmFullAccess ? { confirmFullAccess: true } : {}),
      options,
    }, followHelpers(view, ({ type, data, at }) => {
      if (!keepsRetry.has(type)) clearRetry(view);
      if (type === "agent_delta" || type === "agent_event" || type === "agent_status") {
        if (view.activity.receive(type, data, at) && visible()) workbench.activity.progress(view.activity.agents);
      }
      if (["agent_started", "agent_finished", "tool_end", "runtime_activity", "message"].includes(type)
          && view.activity.receive(type, data, at) && visible()) workbench.activity.sync(view.sessionId, view.activity, true);
      if (["agent_started", "agent_finished", "agent_status", "agent_event", "agent_delta"].includes(type)) {
        view.updateHelper(view.activity.agents.get(data.id));
        if (type === "agent_started" || type === "agent_finished") renderSessions();
      }
      if (type === "started") {
        announceResponse(view, "Response started");
        const model = data.model;
        const profile = profiles().find(item => item.id === model?.provider);
        Object.assign(view, {
          steer: false, canPause: Boolean(data.canPause), pauseRequested: false, paused: null, loopGuard: false,
          turn: 0, maxTurns: 0, autoContinued: 0, autoContinueLimit: 0, recoveryNote: "",
          runModelLabel: typeof model === "string" ? model : model?.model ? desktopModelName(profile, model.model)
            : model?.label || modelLabel,
          runReasoning: data.reasoning ?? null, startedAt: Date.now(),
        });
        timing.textContent = "";
        timing.title = "";
        runStartedAt = at ?? view.startedAt;
        lastRunTiming = undefined;
        clearInterval(runTick);
        runTick = setInterval(() => {
          timing.textContent = formatDuration(Date.now() - runStartedAt);
          showHelperStatus(view);
          if (visible() && $("run-elapsed")) $("run-elapsed").textContent = formatDuration(Date.now() - view.startedAt);
        }, 1000);
        runs.delete(requestId);
        view.id = data.id;
        view.sessionId = data.sessionId ?? view.sessionId;
        view.projectId = data.projectId ?? projectId;
        view.kind = data.kind ?? "chat";
        runs.set(data.id, view);
        void restoreRuns();
        guidance.start(data.id, data.guidance ? data.guidance.mode : info.steeringMode);
        if (data.browser?.available === false && data.browser.reason?.includes("Another conversation")) view.info = data.browser.reason;
        if (visible()) {
          renderRunNote();
          workbench.browserRun?.(data.browser);
        }
        if (data.handoff) {
          view.info = "Handing off from " + runtimeNames[data.handoff.from] + " to " + runtimeNames[data.handoff.to] + "…";
          if (visible()) renderRunNote();
        }
        status.textContent = data.handoff ? view.info : data.command ? `Running /${data.command.name}…`
          : info.session === "vendor" ? `Opening ${info.label}…`
          : regenerating ? "Regenerating…" : "Starting…";
        renderSessions();
        projectControls();
      } else if (type === "command_result") {
        optimistic?.remove();
        sent = true;
        if (data.settings && view.session) view.session.settings = { ...view.session.settings, ...data.settings };
        if (!visible()) return;
        if (data.session) {
          view.session = data.session;
          view.sessionId = data.session.id;
          state.session = data.session;
          state.permissionConfirmedFullAccess = false;
          inheritDraft();
          updateRoute();
          $("chat-actions").hidden = state.view !== "chat";
          void loadCommands();
        }
        if (data.settings) renderModel();
        if (data.exportSessionId) void downloadSession(data.exportSessionId);
        if (data.name === "mcp") {
          ++catalogRequest;
          showMcpCatalog(Boolean(data.catalog), data.catalog);
          show("mcp");
        }
        if (data.name === "plugins") show("plugins");
        if (data.agents) show("agents");
        if (data.name === "model" && data.selection) $("model-picker").open = true;
        if (data.name === "reasoning" && data.modes) {
          $("model-picker").open = true;
          $("reasoning-mode").focus();
        }
        notice(data.message, "info");
      } else if (type === "session") {
        view.sessionId = data;
        guidance.bind(data);
        if (view.session?.id === data) return;
        if (chosenReasoning) effort.drafts.set(data, chosenReasoning);
        view.session = { id: data, projectId, runtime, title: (prompt || attachments[0]?.name || "New chat").slice(0, 80), events: [],
          settings: {
            ...(permission ? { permissionPreset: permission } : {}),
            ...(info.modelSource === "provider" && options.provider && options.model
              ? { model: { provider: options.provider, model: options.model } } : {}),
            ...(runtimeSelection && info.session === "vendor" ? { runtimeSelection } : {}),
          } };
        state.draftModel = null;
        inheritDraft();
        if (projectId === activeProject()?.id && !state.sessions.some(item => item.id === data))
          state.sessions.unshift({ id: data, title: view.session.title, updatedAt: Date.now() });
        if (!visible()) { renderSessions(); syncControls(); return; }
        state.session = view.session;
        state.permissionConfirmedFullAccess = false;
        renderSessions();
        updateRoute();
        $("chat-actions").hidden = state.view !== "chat";
        syncControls(); // the new chat's run-safe actions become available
      } else if (type === "turn_start") {
        if (data.turnId) turns.begin(data.turnId, data.cause);
        view.liveModel = null;
        if (visible()) state.liveModel = null;
      } else if (type === "guidance") {
        guidance.event(data);
      } else if (type === "model_usage") {
        view.liveModel = data;
        turns.model(turns.resolve(data.turnId), modelIdentity(null, data));
        if (visible()) { state.liveModel = data; renderModel(); }
      } else if (type === "run_status") {
        if (data.phase === "tool_args") {
          const label = toolArgsLabel(data);
          status.textContent = label;
          status.dataset.state = "active";
          const elapsed = Number.isFinite(data.elapsedMs) && data.elapsedMs >= 1000
            ? ` · ${Math.floor(data.elapsedMs / 1000)}s` : "";
          showThinking(activePending(), label + elapsed, label);
        } else if (data.phase === "retry") {
          startRetry(view, requestRetry(data), label => showThinking(activePending(), label));
        } else if (data.phase === "request") {
          showThinking(activePending());
          status.textContent = data.attempt > 1
            ? `Retry ${data.attempt - 1}/${data.maxAttempts - 1} · requesting again…`
            : "Waiting for the model…";
          status.dataset.state = "active";
        }
      } else if (type === "steer_ready") {
        view.steer = info.steering && guidance.mode !== null;
        projectControls();
      } else if (type === "steer_closed") {
        view.steer = false;
        projectControls();
      } else if (type === "runtime_activity") {
        // Modern runtimes identify individual calls, including concurrent commands.
        // Older producers only supply a name, so pair their events in order.
        const key = runtimeKey(data.turnId, data.id, data.name);
        const queue = liveActivities.get(key) ?? [];
        const terminal = data.status === "failed" || data.status === "stopped";
        const display = data.display && terminal
          ? { ...data.display, status: data.status, error: data.display.error || data.error } : data.display;
        const done = display ? activityStatus(display) !== "running"
          : /^(completed|failed|stopped|cancelled|declined|success|error)$/i.test(data.status);
        let tool = data.id ? queue[0] : done ? queue.shift() : undefined;
        const helperId = display?.subagent?.id || data.id?.replace(/:agent$/, "");
        const helper = display?.subagent && helperTools.get(runtimeKey(data.turnId, helperId));
        if (!tool && helper) {
          tool = helper;
          tool.row.dataset.callId = data.id;
          queue.push(tool);
        }
        if (!tool) {
          tool = toolActivity(data, view.activity);
          runtimeRows.push(tool.row);
          append(tool.row, turns.resolve(data.turnId));
          if (data.id || !done) queue.push(tool);
        }
        tool.finished = done;
        liveActivities.set(key, queue);
        if (data.display?.mcp) {
          const use = { id: data.id ?? tool.row, name: data.name, display: data.display };
          pluginUses.set(tool.row, use);
          includePlugin(turns.resolve(data.turnId), use, tool.row.closest(".tool-group"));
        }
        if (display) tool.update(display);
        else tool.set(data.status, data.error || data.output, /failed|error/i.test(data.status));
        status.textContent = `${data.name} · ${display ? activityStatus(display) : data.status}`;
      } else if (type === "message_start") {
        status.textContent = "Waiting for the model…";
        showThinking(pendingEntry(data.responseId, data.turnId));
      } else if (type === "message_reasoning") {
        status.textContent = "Thinking about the answer…";
        const entry = pendingEntry(data.responseId);
        showThinking(entry);
        if (typeof data.text === "string" || typeof data.delta === "string") {
          const next = applyStreamUpdate(entry.reasoning, data);
          entry.reasoningReplaced ||= next.replaced;
          if (next.dirtyFrom !== undefined) {
            entry.reasoningDirtyFrom = Math.min(entry.reasoningDirtyFrom ?? Infinity, next.dirtyFrom);
          }
          entry.reasoning = next.value;
          scheduleRender();
        }
      } else if (type === "message_delta") {
        status.textContent = "Writing the answer…";
        const entry = pendingEntry(data.responseId);
        if (typeof data.text === "string" || typeof data.delta === "string") {
          const next = applyStreamUpdate(entry.text, data);
          entry.textReplaced ||= next.replaced;
          if (next.dirtyFrom !== undefined) {
            entry.textDirtyFrom = Math.min(entry.textDirtyFrom ?? Infinity, next.dirtyFrom);
          }
          entry.text = next.value;
          // A later tool status may update or remove the label before the next paint.
          if (entry.text.trim()) showAnswer(entry);
          else showThinking(entry);
          scheduleRender();
        }
      } else if (type === "delta") {
        // Legacy text stream: consume it only when no identified message stream is active.
        if (pending.size <= (pending.has("delta") ? 1 : 0)) {
          const entry = pendingEntry("delta");
          entry.text += data;
          showAnswer(entry);
          scheduleRender();
        }
      } else if (type === "message") {
        if (data.role === "system" && data.runtimeHandoff) {
          turns.divider(runtimeDivider(data, info.label, { runtimeSelection, reasoning }));
          view.info = "";
          if (visible()) renderRunNote();
        } else if (data.role === "user") {
          if (!data.guidance?.id && !data.background) {
            optimistic?.remove();
            sent = true;
          }
          if (data.guidance?.id) guidance.delivered(data.guidance.id);
          const scroll = $("scroll");
          const follow = visible() && followingChat(scroll);
          appendUser(turns, data, view.session, view.activity);
          turnRail.sync();
          if (follow) scroll.scrollTop = scroll.scrollHeight;
          status.textContent = "Waiting for the model…";
        } else if (data.role === "tool") {
          const turn = turns.resolve(data.turnId);
          if (info.session === "vendor") {
            if (!runtimeRows.length && data.activities?.length) appendSavedActivities(data, preview ?? turns.assistant(turn, runtime), turn, view.activity);
            else if (data.display || !runtimeRows.length) append(runtimeActivity(data, view.activity), turn);
            else if (data.id) {
              for (const row of runtimeRows.splice(0)) row.dataset.activityKey = activityKey(data);
            }
          } else {
            const tool = getTool({ id: data.toolCallId, name: data.name ?? data.display?.title }, turn);
            includePlugin(turn, { ...tool.call, display: data.display }, tool.row.closest(".tool-group"));
            if (!tool.finished || data.display) finishTool(tool, data.content, data.changes, data.display);
            else workbench.artifact(tool.row, data.changes);
            const warning = storageNotice(data);
            if (warning) append(warning, turn);
          }
          status.textContent = "Waiting for the model…";
        } else {
          const entry = pending.get(data.responseId) ?? pending.get("delta");
          const turn = entry?.turn ?? turns.resolve(data.turnId);
          turns.model(turn, modelIdentity(data, view.liveModel));
          const node = messageNode(data, view.session);
          if (entry) {
            const open = reasoningState(entry.details);
            pending.delete(data.responseId);
            pending.delete("delta");
            keepFollowing(() => {
              if (node) restoreRawCards(node, rawCardIndexes(entry.stage));
              entry.details?.closest(".tool-group")?.classList.remove("pending");
              const details = node?.querySelector(":scope > .reasoning");
              placeResponse(responseBlock(turn), node, entry);
              restoreReasoning(details, open);
            });
          } else keepFollowing(() => placeResponse(responseBlock(turn), node));
          if (data.content?.trim()) keepFollowing(() => settleActivity(liveGroup));
          else if (liveGroup?.dataset.startedAt) startActivity(liveGroup, "Working…");
          for (const call of data.toolCalls ?? []) getTool(call, turn, true);
        }
      } else if (type === "tool_start") {
        activePending()?.stage.querySelector(".thinking")?.remove();
        const tool = getTool(data, turns.resolve(data.turnId), true);
        includePlugin(tool.turn, { ...tool.call, ...data }, tool.row.closest(".tool-group"));
        if (data.display) tool.update(data.display);
        else {
          tool.describe(data.args);
          tool.set("Running");
        }
        status.textContent = toolPhase(data.name);
      } else if (type === "tool_end" || type === "tool_error") {
        const tool = getTool({ id: data.id, name: data.tool }, turns.resolve(data.turnId));
        finishTool(tool, type === "tool_end" ? data.result : { error: data.error || "Tool failed", details: data.details }, undefined, data.display);
        status.textContent = type === "tool_error" ? "Tool failed · continuing…" : "Reading the tool result…";
      } else if (type === "approval") {
        if ((data.runId && data.runId !== view.id) || view.approvals.has(data.id)) return;
        const subject = data.subagentId ? "Subagent waiting" : "Waiting";
        status.textContent = subject + (["input", "elicitation"].includes(data.kind) ? " for input" : " for approval");
        status.dataset.state = "approval";
        const tool = data.callId ? toolCalls.get(data.callId) : undefined;
        if (tool) tool.set("Waiting for approval");
        else if (liveGroup?.dataset.startedAt) startActivity(liveGroup, status.textContent);
        const panel = approve(data, view, clearApproval);
        // The panel shrinks the chat while it is still docked above the composer.
        keepFollowing(() => {
          view.approval.append(panel);
          append(view.approval, tool?.turn ?? turns.resolve(data.turnId));
        });
        void refreshInbox();
        view.approvals.set(data.id, { panel, tool, helper: Boolean(data.subagentId) });
        view.pendingApprovals = view.approvals.size;
        announceResponse(view, status.textContent, true);
        renderSessions();
        syncControls();
        // A newly arrived request must never focus a decision button.
        if (visible()) updateTimers();
      } else if (type === "approval_closed") {
        clearApproval(data.id, data.allow);
        if (data.reason === "expired") report("The approval request expired after five minutes and was denied.");
      } else if (type === "agent_started") {
        state.agents.set(data.id, { ...data, at, session: view.sessionId, events: [] });
        renderAgents();
      } else if (type === "agent_event") {
        const agent = state.agents.get(data.id);
        const { type: kind, data: payload } = data.event;
        if (agent && ["tool_start", "tool_end", "tool_error"].includes(kind)) {
          agent.events.push(`${kind === "tool_start" ? "Running" : kind === "tool_end" ? "Finished" : "Error"} ${payload.name ?? payload.tool}`);
          if (agent.events.length > 40) agent.events.shift();
          renderAgents();
        }
      } else if (type === "agent_delta") {
        const agent = state.agents.get(data.id);
        if (agent) {
          agent.partial = ((agent.partial ?? "") + data.text).slice(-20000);
          const output = document.querySelector(`[data-agent-output="${CSS.escape(data.id)}"]`);
          if (output) {
            output.hidden = false;
            output.textContent = agent.partial;
          }
        }
      } else if (type === "agent_finished") {
        status.textContent = "Reading the subagent’s result…";
        const agent = state.agents.get(data.id);
        state.agents.set(data.id, { ...agent, ...data, done: true });
        renderAgents();
      } else if (type === "artifact" || type === "memory_draft") {
        workbench.docs.event(type, data);
        toolCalls.get(data.toolCallId)?.documentResult(type === "artifact"
          ? { artifactId: data.artifact.id, title: data.artifact.title, action: data.action }
          : { draftId: data.draft.id, title: data.draft.title });
      } else if (type === "log") {
        // Agent runtimes explain here why a mode is off or what they wait for.
        if (info.session === "vendor" && typeof data === "string") {
          view.info = data;
          if (visible()) renderRunNote();
        }
      } else if (type === "turn_progress") {
        view.turn = data.turn;
        if (visible()) renderRunNote();
      } else if (type === "recovery") {
        view.recoveryNote = {
          context_overflow: "Compacted context",
          truncated: "Continuing truncated response",
          provider_backoff: "Retrying provider",
          loop_guard: "Repeated tool errors",
          loop_guard_stop: "Stopping after repeated tool errors",
          steered: "Steering to next step",
        }[data.kind] ?? "";
        if (isBackoff(data)) startRetry(view, backoffRetry(data), label => showThinking(activePending(), label));
        if (visible()) renderRunNote();
      } else if (type === "turn_limit") {
        view.maxTurns = data.maxTurns ?? 0;
        view.autoContinued = data.autoContinued ?? 0;
        view.autoContinueLimit = data.autoContinueLimit ?? 0;
        if (data.action === "continued") {
          view.info = "Continued automatically (" + data.autoContinued + "/" + data.autoContinueLimit + ")";
        }
        if (visible()) renderRunNote();
      } else if (type === "run_paused") {
        view.paused = { turns: data.turns ?? view.turn, skippedToolCalls: data.skippedToolCalls ?? 0 };
        view.pauseRequested = false;
        if (visible()) renderRunNote();
      } else if (type === "result") {
        lastStopReason = data.stopReason;
        if (lastStopReason === "paused") view.paused ??= { turns: data.turns ?? view.turn, skippedToolCalls: 0 };
        view.loopGuard = lastStopReason === "loop-guard";
        lastRunTiming = { durationMs: data.durationMs, firstTokenMs: data.firstTokenMs };
        view.limit = resultLimit(data, runtime);
        if (visible()) renderRunNote();
      } else if (type === "error") {
        runFailed = true;
        if (!view.limit) report(runtimeError(runtime, typeof data === "string" ? data : pretty(data)));
      } else if (type === "variant_committed") {
        variantCommitted = true;
      } else if (type === "context") {
        if (data.kind === "rules_activated" && Array.isArray(data.rules)) {
          status.textContent = `${data.rules.length} context rules activated`;
        } else if (data.kind === "compaction" && Number.isInteger(data.dropped)) {
          status.textContent = `Context compacted · ${data.dropped} messages excluded`;
        }
      } else if (type === "finished") {
        view.finished = finished = true;
        stopped = data.stopped || lastStopReason === "aborted";
        if (stopped) {
          view.paused = null;
          view.loopGuard = false;
        } else if (data.paused || lastStopReason === "paused") {
          view.paused ??= { turns: view.turn, skippedToolCalls: 0 };
        }
        view.pauseRequested = false;
        view.completed = !stopped && !runFailed && data.code === 0 && lastStopReason !== "failed";
        view.steer = false;
        clearInterval(runTick);
        clearPending();
        status.textContent = stopped ? "Cancelled"
          : view.paused ? "Paused safely" : view.loopGuard ? "Repeated tool errors"
          : view.limit?.kind === "context" ? "Context limit reached"
          : view.limit?.kind === "turns" || lastStopReason === "max-turns" ? "Turn limit reached"
          : view.limit?.kind === "output" || lastStopReason === "truncated" ? "Response truncated"
          : runFailed || data.code !== 0 || lastStopReason === "failed" ? "Run failed" : "Completed";
        announceResponse(view, status.textContent === "Completed" ? "Response complete" : status.textContent);
        // Prefer the loop's measurement; fall back to the client-observed span
        // (which includes request and retry time) when the run failed early.
        const metrics = lastRunTiming ?? (runStartedAt !== undefined ? { durationMs: at - runStartedAt } : undefined);
        if (metrics?.durationMs !== undefined) {
          timing.textContent = formatDuration(metrics.durationMs);
          timing.title = metrics.firstTokenMs !== undefined
            ? `First token after ${formatDuration(metrics.firstTokenMs)}`
            : "Total run time";
        }
      }
    }), view);
    if (!finished) throw new Error("The connection closed before the run ended.");
  } catch (error) {
    clearRetry(view);
    if (["duplicate_request", "session_busy"].includes(error.code) && error.details?.runId) {
      view.recover = error.details.runId;
      status.textContent = "Checking run…";
    } else {
      const message = error.code === "full_access_unconfirmed" ? "Confirm Full Access for the new runtime or choose a restricted preset."
        : error.code === "handoff_unsupported" ? "This command cannot hand off. Switch back or send a new message."
        : error.code === "run_limit" ? "Up to " + (error.details?.limit ?? state.runLimit ?? 3) +
        " conversations can run at once. Stop one or wait." : runtimeError(runtime, error.message);
      report(message);
      view.info = message;
      status.textContent = error.code === "run_limit" ? "Run limit reached" : "Run interrupted";
      announceResponse(view, status.textContent);
    }
  } finally {
    view.steer = false;
    clearInterval(runTick);
    let partial = "";
    let partialReasoning = "";
    for (const entry of pending.values()) {
      if (entry.text && !partial) partial = entry.text;
      if (entry.reasoning && !partialReasoning) partialReasoning = entry.reasoning;
    }
    clearPending();
    for (const id of view.approvals.keys()) clearApproval(id);
    delete status.dataset.state;
    delete view.updateHelper;
    for (const queue of liveActivities.values()) {
      for (const tool of queue) if (!tool.finished) tool.set(stopped ? "Stopped" : "Interrupted");
    }
    for (const tool of toolCalls.values()) {
      if (!tool.finished) tool.set(stopped ? "Stopped" : "Interrupted");
    }
    settleActivity(liveGroup);
    if (visible()) { state.run = null; state.steer = false; }
    const previewReasoning = reasoningState([...preview?.querySelectorAll(".reasoning") ?? []].at(-1));
    if (handoff) {
      vendorDrafts.delete(selectionKey);
      handoffs.delete(previous.id);
      if (visible() && !sent) state.catalog = handoff.originalCatalog;
    }
    // Stop and delete: the chat is deleted once this run has ended.
    const deletingRun = Boolean(view.sessionId) && view.sessionId === state.stopDeleting;
    try {
      if (deletingRun) {
        // The delete flow resets the chat when it completes.
      } else if (view.sessionId) {
        view.session = await request(`/api/sessions/${view.sessionId}`);
        if (visible()) {
          state.session = view.session;
          state.permission = view.session.settings?.permissionPreset;
          state.permissionConfirmedFullAccess = false;
        }
        if (visible() && sessionRuntime() && sent) {
          vendorDrafts.delete(vendorKey());
          state.catalog = null;
        }
        if (chosenReasoning && view.session.settings?.reasoning === chosenReasoning) {
          effort.drafts.delete(reasoningKey);
          effort.drafts.delete(view.sessionId);
        }
        // A dropped stream can miss the acknowledgement. Match only new events,
        // never a previous identical prompt or an unrelated guidance message.
        if (!sent && !continueSession && view.session.timeline?.some(item =>
          item.eventIndex >= firstNewEvent && item.role === "user" && !item.guidance && !item.background &&
          (attachments.length ? sameAttachments(item.attachments ?? [], attachments) : item.content === expanded))) {
          optimistic?.remove();
          sent = true;
        }
        if (visible()) {
          const scroll = $("scroll");
          const follow = !regenerating && followingChat(scroll);
          const top = scroll.scrollTop;
          renderMessages(regenerating ? regenerateAt : undefined, variantCommitted ? previewReasoning : undefined, stopped);
          if (follow) scroll.scrollTop = scroll.scrollHeight;
          else if (!regenerating) scroll.scrollTop = top;
        }
      }
      if (visible() && finished && !deletingRun) await threads.shown();
      if (!deletingRun) await refreshSessions();
      if (!deletingRun && onboardingState() && !onboardingDetectedSet().has("first-message") && !onboardingUi.pending) {
        void syncOnboarding().catch(error => notice(error.message));
      }
      if (state.view === "agents") await refreshAgents();
    } catch (error) { report(error.message); }
    if (sent || view.completed || view.recover) {
      for (const file of attachments) unsentPastes.delete(file.path);
    }
    runs.delete(view.id ?? requestId);
    discardUnusedPastes();
    view.running = view.reconnecting = false;
    if (visible()) renderHelperStrip([]);
    if (!view.recover) void restoreRuns();
    view.stopping = false;
    if (visible()) state.run = null;
    if (finished) view.info = "";
    if (view.sessionId && !deletingRun && !view.recover) outcomes.set(view.sessionId, {
      paused: view.paused, loopGuard: view.loopGuard,
      status: status.textContent, limit: view.limit, error: view.error, info: view.info, timing: timing.textContent,
    });
    guidance.end(stopped);
    optimistic?.remove();
    if (!sent && !continueSession && !view.recover && !deletingRun && !view.completed && (attachments.length || !prompt.startsWith("/"))) {
      const occupied = state.contextDrafts.has(draftKey) || (visible() ? $("prompt").value : state.drafts.has(draftKey));
      if (!stopped || (occupied && draft.context.length)) {
        failedSend(draftKey, requestId, prompt, attachments, view.error || "Delivery could not be confirmed. Check the chat before retrying.", draft);
      }
      if (!occupied && visible()) restorePrompt(draft, false);
      else if (!occupied) {
        state.drafts.set(draftKey, draft.text);
        setContext(draft.context, draftKey);
      }
    }
    if (view.recover) {
      if (visible()) state.busy = false;
      await restoreRuns(visible() ? view.recover : undefined);
      if (visible()) status.textContent = "Already submitted";
    }
    renderSessions();
    if (!visible()) {
      if (view.sessionId && !deletingRun && !view.recover && !view.completed) {
        followUps.failFollowUps(view.sessionId, stopped);
      }
      syncControls();
      return;
    }
    state.liveModel = null;
    renderRunNote();
    preview?.remove();
    if ((sent || continueSession) && !view.completed && !view.recover && !view.limit && !view.paused && !view.loopGuard &&
        !deletingRun && view.sessionId && !view.messages.querySelector(":scope > .turn-notice")) {
      view.messages.append(recoveryNotice(stopped ? "cancelled" : "failed",
        stopped ? "Turn cancelled." : "Check the last result before retrying.", view.error));
    }
    if (partial && !regenerating) append(activity("Partial reply / Interrupted", partial));
    if (partialReasoning && !regenerating) {
      keepFollowing(() => appendReasoning(openActivity(responseBlock(turns.resolve()), el, icon),
        reasoningBlock(partialReasoning, { interrupted: true })));
    }
    state.busy = false;
    $("stop").disabled = false;
    syncControls();
    workbench.refreshReview();
    setEmpty(!$("messages").childElementCount);
    renderModel();
    renderSources();
    void refreshMemory();
    if (view.sessionId && state.session?.id === view.sessionId && !deletingRun && !view.recover) {
      if (view.completed) {
        runFollowUp(view);
      } else {
        followUps.failFollowUps(view.sessionId, stopped);
      }
    }
  }
}

function runFollowUp(view, next = queuedFor(view.sessionId)[0]) {
  if (!next || next.starting || next.session !== state.session?.id || next.status !== "queued") return;
  next.starting = true;
  refreshQueueRail();
  void runChat(next.text, false, undefined, false, {
    id: next.id, draft: next.draft,
    commit: () => followUps.commitFollowUp(next.id),
    restore: () => followUps.failFollowUps(view.sessionId, false, "Could not start follow-up"),
  }).finally(() => {
    next.starting = false;
    refreshQueueRail();
  });
}

async function discover(server) {
  if (state.busy) return;
  state.busy = true;
  syncControls();
  const result = $("mcp-result");
  const status = el("p", server ? `Checking ${server}…` : "Checking configured servers…", "muted");
  status.setAttribute("role", "status");
  result.replaceChildren(status);
  if (server) mcpConnections.delete(server);
  else mcpConnections.clear();
  let hasResults = false;
  try {
    await stream("/api/tools", { projectId: activeProject()?.id, mcpServer: server }, ({ type, data }) => {
      if (type === "tools") {
        hasResults = true;
        const tools = data.filter((tool) => tool.name.startsWith("mcp__"));
        status.textContent = tools.length ? `${tools.length} MCP tool${tools.length === 1 ? "" : "s"} available` : "No MCP tools were returned.";
        for (const tool of tools) result.append(activity(tool.name, tool.description));
      } else if (type === "mcp_connection") {
        mcpConnections.set(data.name, data.status);
      } else if (type === "mcp_resources") {
        result.append(activity(`${data.name} resources`, data.resources.map(({ name, mimeType }) =>
          mimeType ? `${name} · ${mimeType}` : name).join("\n") + (data.truncated ? "\n… Additional resources available" : "")));
      } else if (type === "error" || type === "log") {
        result.append(el("p", typeof data === "string" ? data : pretty(data), "connection-issue"));
      }
    });
    if (!hasResults) status.textContent = "Connection check ended before returning tools.";
  } catch (error) { status.textContent = error.message; }
  finally {
    state.busy = false;
    renderServers();
    renderMcpCatalog();
    syncControls();
  }
}

for (const nav of document.querySelectorAll("[data-view]")) nav.onclick = () => show(nav.dataset.view);
$("back-to-chat").onclick = () => show("chat");
addEventListener("hashchange", () => {
  if (routeReady) void restoreRoute(hashRoute(), { keepWorkbenchWhenMissing: history.state?.workbenchTab !== null });
});
$("breadcrumb-project").onclick = event => {
  event.stopPropagation();
  if (shell.dataset.sidebar !== "expanded") openSidebar(event);
  $("project-shelf").open = true;
  $("project-picker").open = true;
  $("workspace").focus();
};
$("breadcrumb-area").onclick = () => {
  if (!$("workbench").hidden) $("workbench-close").click();
  if (state.view === "chat") return threads.picker();
  if (state.view === "settings") {
    return settingsUi.openSearch();
  }
  const heading = $(state.view + "-title");
  heading?.focus();
  heading?.scrollIntoView({ block: "start" });
};
$("breadcrumb").onclick = () => {
  if (state.view === "settings") {
    selectSettings(selectedSection().dataset.settings);
    selectedSection().focus();
  } else if (state.session) threads.manage(state.session.id);
};
$("breadcrumb-tab").onclick = event => {
  if (event.target === $("breadcrumb-file")) openCommandPalette("@");
  else $("tab-" + workbench.route.workbenchTab)?.focus();
};
$("workbench-back").onclick = () => {
  $("workbench-close").click();
  if (state.view !== "chat") show("chat");
  focusComposer();
};
for (const item of $("sidebar").querySelectorAll("nav button[data-view]")) {
  item.ariaLabel = item.title = item.querySelector("span:last-of-type").textContent;
}
const shell = $("sidebar").closest(".shell");
const wideSidebar = matchMedia("(min-width: 1280px)");
const drawerSidebar = matchMedia("(max-width: 1024px)");
let sidebarOpener;
function syncModalBackground() {
  const sidebar = $("sidebar");
  const workbenchModal = $("workbench").ariaModal === "true";
  const modal = workbenchModal || sidebar.ariaModal === "true";
  const main = document.querySelector("main");
  if (main.inert && !modal && $("approval")?.childElementCount) chatDecisionAfter = performance.now() + 500;
  sidebar.inert = workbenchModal;
  shell.querySelector(".titlebar").inert = main.inert = modal;
  // Keep alerts inside the active dialog's accessibility tree and Tab order.
  const notifications = document.querySelector(".notifications");
  const parent = workbenchModal ? $("workbench") : modal ? sidebar : document.body;
  if (notifications.parentElement !== parent) parent.append(notifications);
}
let sidebarHidden = false;
try { sidebarHidden = localStorage.getItem("penguin-sidebar-hidden") === "true"; } catch { /* Optional preference. */ }
let preferRail = false;
try { preferRail = localStorage.getItem("penguin-sidebar-mode") === "rail"; } catch { /* Optional preference. */ }
function closeSidebar() {
  const sidebar = $("sidebar");
  const expanded = !sidebarHidden && wideSidebar.matches && !preferRail;
  const focused = document.activeElement;
  const wasOpen = sidebar.classList.contains("open");
  shell.dataset.sidebar = sidebarHidden ? "hidden" : expanded ? "expanded" : drawerSidebar.matches ? "drawer" : "rail";
  $("menu").ariaExpanded = String(expanded);
  if (wasOpen) {
    sidebar.classList.remove("open");
    sidebar.removeAttribute("role");
    sidebar.removeAttribute("aria-modal");
    $("project-picker").open = false;
    $("sidebar-scrim").hidden = true;
    syncModalBackground();
  }
  const lostSplitter = focused === $("sidebar-splitter") && !expanded;
  const lostDrawer = wasOpen && (sidebar.contains(focused) || focused === document.body);
  if ((lostSplitter || lostDrawer || (sidebarHidden && sidebar.contains(focused))) && $("workbench").ariaModal !== "true") {
    const target = sidebarOpener?.checkVisibility() ? sidebarOpener : $("menu");
    target.focus({ preventScroll: true });
  }
  sidebarOpener = null;
}
function openSidebar(event) {
  const dismissingWorkbench = $("workbench").ariaModal === "true";
  workbench.dismissOverlay({ navigate: false });
  if (dismissingWorkbench) updateRoute();
  const sidebar = $("sidebar");
  sidebarOpener = event.currentTarget;
  sidebar.classList.add("open");
  $("menu").ariaExpanded = "true";
  if (drawerSidebar.matches) {
    $("sidebar-scrim").hidden = false;
    sidebar.setAttribute("role", "dialog");
    sidebar.ariaModal = "true";
    syncModalBackground();
  }
  $("search").focus();
}
$("menu").onclick = event => {
  if ($("sidebar").classList.contains("open")) return closeSidebar();
  if (!wideSidebar.matches && !sidebarHidden) return openSidebar(event);
  sidebarHidden = !sidebarHidden;
  try { localStorage.setItem("penguin-sidebar-hidden", String(sidebarHidden)); } catch { /* Optional preference. */ }
  for (const menu of $("sidebar").querySelectorAll("details[open]")) {
    if (menu !== $("project-shelf")) menu.open = false;
  }
  closeSidebar();
  if (!wideSidebar.matches) openSidebar(event);
  workbench.resize();
};
wideSidebar.addEventListener("change", closeSidebar);
drawerSidebar.addEventListener("change", closeSidebar);
closeSidebar();
$("sidebar-scrim").onclick = closeSidebar;
$("rail-chats").onclick = openSidebar;
$("rail-project").onclick = $("breadcrumb-project").onclick;
$("project-trust").onclick = manageTrust;
$("filter-chats").onclick = () => {
  $("chat-filters").hidden = !$("chat-filters").hidden;
  $("filter-chats").ariaExpanded = String(!$("chat-filters").hidden);
};
$("new").onclick = () => newChat();
$("new-worktree").onclick = prepareWorktree;
$("search").oninput = () => searchSidebar();
$("search").onchange = () => rememberSearch();
$("search").onkeydown = event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter") {
    event.preventDefault();
    rememberSearch();
    clearTimeout(sidebarTimer);
    refreshSessions(true).catch(error => notice(error.message));
  } else if (event.key === "Escape" && $("search").value) {
    event.preventDefault();
    event.stopPropagation();
    $("search").value = "";
    searchSidebar(0);
  }
};
for (const control of filterButtons) control.onclick = () => {
  control.ariaPressed = String(control.ariaPressed !== "true");
  searchSidebar(0);
};
$("reasoning-mode").onchange = async () => {
  const chosen = $("reasoning-mode").value;
  if (!effort.data?.modes.includes(chosen) || state.busy || state.operation || effort.saving || permissionSave) return;
  const session = state.session;
  effort.fallback = "";
  if (!session?.id || pendingHandoff()) {
    effort.drafts.set(composerKey(), chosen);
    renderReasoning();
    return;
  }
  const path = reasoningPath();
  effort.saving = true;
  const save = (async () => {
    try {
      const data = await request(path, "PATCH", { reasoning: chosen });
      effort.drafts.delete(session.id);
      if (state.session?.id === session.id && reasoningPath() === path) {
        state.session.settings = { ...state.session.settings, reasoning: data.selected };
        await loadReasoning(true);
      }
    } catch (error) {
      notice(error.message);
      renderReasoning();
    } finally {
      effort.saving = false;
      syncControls();
    }
  })();
  effort.savePromise = save;
  syncControls();
  await save;
};
$("refresh-memory").onclick = refreshMemory;
$("add-note").onclick = () => noteEditor();
$("import-note").onclick = importNote;
const codeComposer = { open: false, replaceStart: null, replaceEnd: null, dismissedAt: null, fromBackticks: false };

function detectBacktickFence(input) {
  const caret = input.selectionStart ?? input.value.length;
  if (caret !== input.selectionEnd || caret < 3) return null;
  const before = input.value.slice(0, caret);
  if (!before.endsWith("```")) return null;
  const start = caret - 3;
  if (start > 0 && before[start - 1] !== "\n") return null;
  let openFence = 0;
  for (const line of before.slice(0, start).split("\n")) {
    const match = /^(`{3,})(.*)$/.exec(line);
    if (!match) continue;
    const len = match[1].length;
    const info = match[2].trim();
    if (!openFence) openFence = len;
    else if (len >= openFence && !info) openFence = 0;
  }
  return openFence ? null : { start, end: caret };
}

function resetCodeComposer() {
  codeComposer.open = false;
  codeComposer.replaceStart = null;
  codeComposer.replaceEnd = null;
  codeComposer.fromBackticks = false;
  codeComposer.dismissedAt = null;
  $("code-composer").hidden = true;
  $("insert-code")?.setAttribute("aria-expanded", "false");
}

function openCodeComposer({ start, end, initialCode = "", lang = "", fromBackticks = false } = {}) {
  const input = $("prompt");
  const selStart = Number.isInteger(start) ? start : (input.selectionStart ?? input.value.length);
  const selEnd = Number.isInteger(end) ? end : (input.selectionEnd ?? selStart);
  closeSlash();
  closeMentions();
  codeComposer.open = true;
  codeComposer.replaceStart = selStart;
  codeComposer.replaceEnd = selEnd;
  codeComposer.fromBackticks = Boolean(fromBackticks);
  $("code-composer-lang").value = lang;
  $("code-composer-input").value = initialCode;
  updateCodeCount();
  $("code-composer").hidden = false;
  $("insert-code").setAttribute("aria-expanded", "true");
  $("code-composer-input").focus();
}

function closeCodeComposer(keepRaw = true, focusPrompt = true) {
  if (!codeComposer.open) return;
  const dismissedAt = keepRaw && codeComposer.fromBackticks ? codeComposer.replaceStart : null;
  resetCodeComposer();
  codeComposer.dismissedAt = dismissedAt;
  if (focusPrompt) focusComposer();
}

function safeFenceFor(code) {
  const longest = [...code.matchAll(/`{3,}/g)].reduce((max, match) => Math.max(max, match[0].length), 0);
  return "`".repeat(longest >= 3 ? longest + 1 : 3);
}

function insertCodeBlock() {
  if (!codeComposer.open) return;
  const input = $("prompt");
  const lang = $("code-composer-lang").value.trim().replace(/\s+/g, "");
  const rawCode = $("code-composer-input").value.replace(/\r\n?/g, "\n");
  const start = codeComposer.replaceStart ?? (input.selectionStart ?? input.value.length);
  const end = codeComposer.replaceEnd ?? start;
  const fence = safeFenceFor(rawCode);
  const prefix = start > 0 && input.value[start - 1] !== "\n" ? "\n" : "";
  const after = input.value.slice(end);
  const suffix = after && !after.startsWith("\n") ? "\n" : after ? "" : "\n";
  const body = rawCode.endsWith("\n") ? rawCode.slice(0, -1) : rawCode;
  const snippet = `${prefix}${fence}${lang}\n${body}\n${fence}${suffix}`;
  if (input.value.length + snippet.length - (end - start) > input.maxLength) {
    return notice("This code block would exceed the 48000 character message limit.", "warning");
  }
  resetCodeComposer();
  input.setRangeText(snippet, start, end, "end");
  syncDraft();
  updateCommandHint();
  focusComposer();
}

$("prompt").oninput = () => {
  clearRecall();
  if (codeComposer.dismissedAt !== null && $("prompt").value.slice(codeComposer.dismissedAt, codeComposer.dismissedAt + 3) !== "```") {
    codeComposer.dismissedAt = null;
  }
  const fence = !state.picking ? detectBacktickFence($("prompt")) : null;
  syncDraft();
  updateSlash();
  updateMentions();
  updateCommandHint();
  if (fence && codeComposer.dismissedAt !== fence.start) {
    openCodeComposer({ start: fence.start, end: fence.end, fromBackticks: true });
  }
};
function updateCodeCount() {
  const count = $("code-composer-input").value.split("\n").length;
  $("code-composer-count").textContent = count + (count === 1 ? " line" : " lines");
}
$("code-composer-input").addEventListener("input", updateCodeCount);
$("code-composer-input").addEventListener("keydown", (event) => {
  if (event.key === "Escape") { event.preventDefault(); closeCodeComposer(true); return; }
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); insertCodeBlock(); return; }
  if (event.key !== "Tab") return;
  const area = $("code-composer-input");
  const start = area.selectionStart ?? 0;
  const end = area.selectionEnd ?? start;
  const value = area.value;
  if (!event.shiftKey && start === end) {
    event.preventDefault();
    area.setRangeText("  ", start, end, "end");
    return;
  }
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const blockEnd = end > lineStart && value[end - 1] === "\n" ? end - 1 : end;
  const segment = value.slice(lineStart, blockEnd);
  const lines = segment.split("\n");
  if (event.shiftKey) {
    const hasIndent = lines.some((line) => /^(?: {1,2}|\t)/.test(line));
    if (!hasIndent) return;
    event.preventDefault();
    let removedBeforeStart = 0;
    const updated = lines.map((line, index) => {
      const strip = /^ {1,2}/.exec(line)?.[0].length ?? (line.startsWith("\t") ? 1 : 0);
      if (index === 0) removedBeforeStart = Math.min(strip, Math.max(0, start - lineStart));
      return line.slice(strip);
    }).join("\n");
    area.setRangeText(updated, lineStart, blockEnd, "select");
    area.setSelectionRange(Math.max(lineStart, start - removedBeforeStart), lineStart + updated.length);
  } else {
    event.preventDefault();
    const updated = lines.map((line) => "  " + line).join("\n");
    area.setRangeText(updated, lineStart, blockEnd, "select");
    area.setSelectionRange(start + 2, lineStart + updated.length);
  }
});
$("code-composer-lang").addEventListener("keydown", (event) => {
  if (event.key === "Escape") { event.preventDefault(); closeCodeComposer(true); return; }
  if (event.key === "Enter") {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) insertCodeBlock();
    else $("code-composer-input").focus();
  }
});
$("code-composer-cancel").onclick = () => closeCodeComposer(true);
$("code-composer-insert").onclick = insertCodeBlock;
$("insert-code").onclick = () => {
  if (codeComposer.open) { closeCodeComposer(true); return; }
  const input = $("prompt");
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  openCodeComposer({ start, end, initialCode: input.value.slice(start, end) });
};
$("alert").lastElementChild.onclick = () => { $("alert").hidden = true; };
$("dialog-x").onclick = $("cancel").onclick = () => $("dialog").close();
$("dialog").addEventListener("cancel", (event) => {
  if ($("cancel").disabled) event.preventDefault();
});
$("add-project").onclick = $("empty-add-project").onclick = () => projectEditor();
$("rename-project").onclick = () => projectEditor(activeProject());
$("delete-project").onclick = () => {
  const project = activeProject();
  modal("Delete project?", "Delete project", () => changeProject(`/api/projects/${project.id}`, "DELETE"), [],
    `Remove “${project.name}” from the project list. Its source files, notes and conversations remain on disk.`);
};
$("attach-image").onclick = () => void addAttachments(clipboardImage);
$("attach-mention").onclick = () => {
  $("attachment-menu").open = false;
  const input = $("prompt");
  const prefix = input.selectionStart && !/\s/.test(input.value[input.selectionStart - 1]) ? " @" : "@";
  if (input.value.length + prefix.length > input.maxLength) return notice("Shorten the message before adding context.", "warning");
  input.setRangeText(prefix, input.selectionStart, input.selectionEnd, "end");
  syncDraft();
  updateSlash();
  updateCommandHint();
  updateMentions(true);
  focusComposer();
};
$("attach").onclick = () => void pickAttachments("file");
$("attach-folder").onclick = () => void pickAttachments("folder");
$("edit-attachments").onclick = () => sourceEditor(false);
$("edit-project-sources").onclick = () => sourceEditor(true);
async function selectChatModel() {
  const session = state.session;
  const selected = { provider: $("provider").value, model: $("model").value };
  if (pendingHandoff()) {
    pendingHandoff().model = selected;
    renderModel();
    return;
  }
  if (!session?.id) {
    state.draftModel = selected;
  } else if (selected.provider && selected.model) {
    providerModelOps++;
    state.operation = true;
    syncControls();
    try {
      await saveModelSelection(session, selected);
    } finally {
      providerModelOps--;
      if (providerModelOps === 0) {
        state.operation = false;
        syncControls();
      }
    }
  }
  if (state.session === session && providerModelOps === 0) renderModel();
}

$("provider").onchange = () => {
  choices($("model"), modelOptions($("provider").value));
  void selectChatModel();
};
$("model").onchange = () => void selectChatModel();
$("autonomy").oninput = describeAgentSettings;
$("prompt-settings").elements.promptMode.onchange = describeAgentSettings;
const agentFields = () => {
  const fields = $("agent-settings").elements;
  return {
    autonomy: Number(fields.autonomy.value), maxConcurrentDelegates: Number(fields.maxConcurrentDelegates.value),
    communication: fields.communication.value,
    alwaysPlan: fields.alwaysPlan.checked, planComplex: fields.planComplex.checked,
    clarifyEarly: fields.clarifyEarly.checked, implementAfterConfirmation: fields.implementAfterConfirmation.checked,
    confirmApproach: fields.confirmApproach.checked,
  };
};
const agentForm = settingsUi.autosave("agent-settings", explicit => saveRuntimeSettings("agent", agentFields(), { quiet: !explicit }), { enabled: () => Boolean(runtimeSettings) });
const restoreRuntimeForm = id => () => {
  settingsUi.setState(id, "saved");
  // Never restore values that were loaded for another project.
  if (runtimeSettings && projectFormOwner === activeProject()?.id) renderRuntimeSettings(runtimeSettings);
};
manualForms.set("prompt-settings", settingsUi.manual("prompt-settings", {
  restore: restoreRuntimeForm("prompt-settings"),
  save() {
    const { promptMode, customInstructions, workflowInstructions } = $("prompt-settings").elements;
    return saveRuntimeSettings("agent", { promptMode: promptMode.value, customInstructions: customInstructions.value, workflowInstructions: workflowInstructions.value });
  },
}));
manualForms.set("project-behavior", settingsUi.manual("project-behavior", {
  restore: restoreRuntimeForm("project-behavior"),
  async save() {
    const owner = projectFormOwner;
    if (!runtimeSettings || owner !== activeProject()?.id) throw new Error("The project changed. Reopen this page to edit its instructions.");
    const sent = projectContextFields();
    await saveRuntimeSettings("projectContext", sent);
    // The project was switched while this was saved, and nothing was edited since.
    if (JSON.stringify(projectDrafts.get(owner)) === JSON.stringify(sent)) projectDrafts.delete(owner);
  },
}));
$("reset-prompt").onclick = async () => {
  try {
    await saveRuntimeSettings("agent", { promptMode: "standard", customInstructions: "", workflowInstructions: "" });
    restoreRuntimeForm("prompt-settings")();
  } catch (error) { notice(error.message); }
};
$("probe-sandbox").onclick = async () => {
  const control = $("probe-sandbox");
  const status = $("sandbox-diagnostic");
  const settings = runtimeSettings;
  const projectId = activeProject()?.id;
  const isCurrent = () => settings === runtimeSettings && projectId === activeProject()?.id;
  control.disabled = true;
  status.textContent = "Testing saved isolation…";
  try {
    const { sandbox } = await request(runtimeSettingsPath(true));
    if (isCurrent()) status.textContent = describeSandboxEnforcement(sandbox);
  } catch (error) {
    if (isCurrent()) status.textContent = `Could not test saved isolation. ${error.message}`;
  }
  finally { control.disabled = false; }
};
$("default-provider").onchange = () => defaultModelChoices();
async function saveRunDefaults(values) {
  const result = await save({ ...values, kind: "defaults" });
  state.draftModel = null;
  state.permission = undefined;
  state.permissionConfirmedFullAccess = false;
  renderBoot();
  await loadRuntimeSettings();
  savedNotice("Run defaults saved.", result);
}
manualForms.set("defaults", settingsUi.manual("defaults", {
  restore: () => renderRunDefaults(),
  save: () => saveRunDefaults(Object.fromEntries(new FormData($("defaults")))),
}));
$("notification-settings").elements.notifyApprovals.onchange = event => {
  $("notification-settings").elements.approvalSound.disabled = !event.target.checked;
};
settingsUi.autosave("background-settings", async () => {
  const { keepRunning, startAtLogin } = $("background-settings").elements;
  await save({ kind: "background", keepRunning: keepRunning.checked, startAtLogin: startAtLogin.checked });
});
const notificationForm = settingsUi.autosave("notification-settings", async explicit => {
  const { notifyApprovals, notifyFinishedRuns, approvalSound } = $("notification-settings").elements;
  await save({ kind: "notifications", notifyApprovals: notifyApprovals.checked,
    notifyFinishedRuns: notifyFinishedRuns.checked, approvalSound: approvalSound.checked });
  if (explicit) notice("Desktop notification settings saved.", "success");
});
const composerForm = settingsUi.autosave("composer-settings", async explicit => {
  const { enterToSend, duringRunMode, queueAfterRun } = $("composer-settings").elements;
  await save({ kind: "composer", enterToSend: enterToSend.value, duringRunMode: duringRunMode.value, queueAfterRun: String(queueAfterRun.checked) });
  if (explicit) notice("Chat input settings saved.", "success");
});
$("dialog").addEventListener("close", () => {
  for (const field of $("dialog-body").querySelectorAll('input[type="password"]')) field.value = "";
});
$("add-provider").onclick = () => providerDialog();
$("install-plugin").onclick = installPlugin;
for (const view of ["installed", "catalog", "claude"]) {
  $(`plugins-${view}-tab`).onclick = () => showPluginView(view);
}
$("plugin-catalog-search").oninput = renderPluginCatalog;
$("plugin-catalog-category").onchange = renderPluginCatalog;
$("plugin-catalog-format").onchange = renderPluginCatalog;
$("refresh-claude-plugins").onclick = () => loadPluginView("claude");
$("add-mcp").onclick = () => mcpDialog();
$("mcp-configured-tab").onclick = () => showMcpCatalog(false);
$("mcp-catalog-tab").onclick = () => showMcpCatalog(true);
$("mcp-search").oninput = renderMcpCatalog;
$("mcp-category").onchange = () => { renderMcpCatalog(); syncControls(); };
const skills = mountSkills({ $, el, button, icon, statePanel, field, modal, request, notice, show, manageTrust, activeProject, state, prependPluginIcon, viewInstalledPlugin, rowFocus, statusChip,
  rendered: () => applyHubFilter("skills"),
  async changed() {
    state.commandsKey = "";
    void loadCommands();
    await refreshIntegrationCounts().catch(error => notice(error.message));
  },
});
$("import-skill").onclick = importSkill;
$("add-hook").onclick = () => hookDialog();
$("discover").onclick = () => void discover();
$("composer").onsubmit = event => {
  event.preventDefault();
  submitDraft();
};
function submitDraft(override) {
  syncDraft();
  if ($("send").disabled) return false;
  if (override === "after" && !canQueueAfterRun()) {
    notice("Queue after run requires an active chat and follow-ups enabled in Settings.", "warning");
    return true;
  }
  closeSlash();
  closeMentions();
  resetCodeComposer();
  const prompt = $("prompt").value.trim();
  clearRecall();
  const action = sendAction(override);
  if (action === "Queue after run") followUps.queueAfterRun(state.session.id, prompt);
  else if (action === "Send") void runChat(prompt);
  else void guidance.send(prompt, action.toLowerCase());
  return true;
}
$("stop").onclick = () => stopRun(currentView);
async function stopRun(view) {
  view.stopping = true;
  renderCockpit();
  if (currentView === view) syncControls();
  try { await request("/api/stop", "POST", { id: view.id }); }
  catch (error) {
    view.stopping = false;
    renderCockpit();
    notice(error.message);
    if (currentView === view) syncControls();
  }
  void restoreRuns();
}
async function downloadSession(id) {
  try {
    const response = await request(`/api/sessions/${id}/export`, "GET", undefined, true);
    const url = URL.createObjectURL(await response.blob());
    const link = el("a");
    link.href = url;
    link.download = `penguin-${id}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  } catch (error) { notice(error.message); }
}
function contextSnapshot() {
  const runtime = activeRuntime();
  const latest = latestModel(state.session?.events?.slice(segmentStart()), state.liveModel);
  if (runtimeInfo()?.session === "vendor") {
    const selection = vendorSelection()?.model;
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
  const preference = modelPreference(profile, model);
  const catalogWindow = preference?.discovered?.contextWindow ?? preference?.contextWindow;
  const metadata = matching ? { ...latest, contextWindow: latest.contextWindow ??
    (!latest.actualModel || latest.actualModel === model ? catalogWindow : undefined) } : null;
  return { provider, model, latest, matching, catalogWindow, metadata, usage: contextUsage(metadata) };
}

function projectContext(snapshot = contextSnapshot()) {
  const { usage, catalogWindow } = snapshot;
  const limit = usage?.window ?? catalogWindow;
  const files = pendingAttachments();
  const extra = Math.ceil($("prompt").value.length / 4) + files.reduce((total, file) =>
    total + (file.size ? Math.ceil(file.size / 4) : file.kind === "folder" ? 2000 : 500), 0) +
    attachedSkills(pendingContext()).length * 500;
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
  const describe = format => usage ? `${usage.source === "estimated" ? "~" : ""}${Math.round(usage.utilization * 100)}% · ${format(usage.tokens)} / ${format(usage.window)}`
    : matching && Number.isFinite(latest.contextTokens) ? `${format(latest.contextTokens)} tokens · limit not configured`
    : catalogWindow ? `Context limit ${format(catalogWindow)}` : "Context unavailable";
  const label = describe(formatTokens.format);
  workbench.activity.context(usage ?? contextUsage(latest));
  const indicator = $("context-indicator");
  $("context-label").textContent = describe(compactTokens.format);
  $("context-label").title = label;
  $("settings-context").textContent = "Current chat · " + label;
  indicator.title = usage ? `Last request context (${usage.source}): ${label}` : label;
  indicator.setAttribute("aria-label", indicator.title);
  indicator.style.setProperty("--context-progress", usage ? `${Math.min(1, usage.utilization) * 100}%` : "0%");
  $("settings-context").parentElement.style.setProperty("--context-progress", indicator.style.getPropertyValue("--context-progress"));
  indicator.disabled = false;
  projectContext(snapshot);
}

$("context-indicator").onclick = () => {
  const { provider, model, matching, latest, catalogWindow, usage } = contextSnapshot();
  const count = matching && Number.isFinite(latest.contextTokens) ? latest.contextTokens : undefined;
  const source = usage?.source ?? (matching ? latest.contextTokensSource : undefined);
  const rows = [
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
    ["Context limit source", matching && latest.contextWindow ? "Last response metadata" :
      catalogWindow ? "Model configuration or catalog" : "Unavailable"],
  ];
  const ring = el("div", undefined, "context-detail-ring");
  ring.style.setProperty("--context-progress", usage ? `${Math.min(1, usage.utilization) * 100}%` : "0%");
  const fields = [el("div", undefined, "context-detail"), ring, usageTable(rows)];
  fields.push(button("View chat usage", () => {
    $("dialog").close();
    showUsage();
  }, "quiet-button"));
  fields.push(button("Subscription limits", () => showUsage(true), "quiet-button"));
  fields.push(button("Preview workspace context", threads.context, "quiet-button"));
  modal("Context usage", "Done", () => {}, fields);
  $("cancel").hidden = true;
};

function showUsage(openLimits = false) {
  const events = transcript(state.session?.events);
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
  threads.usage(state.session?.id, [usage, ...details], openLimits);
}
$("usage-open").onclick = $("settings-usage").onclick = () => showUsage();
$("settings-limits").onclick = () => showUsage(true);
// The welcome composer is centered, so a tall picker can extend past the titlebar.
function fitComposerMenus() {
  const available = $("composer").getBoundingClientRect().top - $("chat").getBoundingClientRect().top - 12;
  $("composer").style.setProperty("--menu-height", Math.max(100, available) + "px");
}
const menuBounds = new ResizeObserver(fitComposerMenus);
menuBounds.observe($("composer"));
menuBounds.observe($("chat"));
function trackDisclosure(menu) {
  const summary = menu.querySelector("summary");
  const sync = () => summary.setAttribute("aria-expanded", String(menu.open));
  menu.addEventListener("toggle", sync);
  sync();
}
const openCommandPalette = mountCommandPalette();
const transientMenus = ["chat-actions", "project-picker", "model-picker", "permission-picker", "attachment-menu"].map($);
transientMenus.forEach(trackDisclosure);
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
  if (event.key === "Escape" && document.querySelector(":popover-open")) return;
  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey &&
      (event.target.isContentEditable || event.target.closest?.("input, textarea, select, [role=textbox], .xterm, .cm-editor"))) return;
  if (state.view === "chat" && matchesKey(event, "terminal")) {
    event.preventDefault();
    if (!event.repeat) workbench.toggleTerminal();
    return;
  }
  if (event.target.closest?.(".xterm, .cm-editor")) return;
  const layout = layoutActions.find(action => action.key && matchesKey(event, action.key));
  if (layout && layout.available()) {
    if (layout.key !== "quickOpen" && (event.target.isContentEditable ||
        event.target.closest?.("input, textarea, select, [role=textbox], .xterm, .cm-editor"))) return;
    event.preventDefault();
    if (!event.repeat) layout.run();
    return;
  }
  if (state.view === "chat" && matchesKey(event, "find")) {
    event.preventDefault();
    chatFind.open();
    return;
  }
  if (event.key === "Escape" && !$("chat-find").hidden) {
    event.preventDefault();
    chatFind.close();
    return;
  }
  if (state.view === "chat" && matchesKey(event, "detail")) {
    event.preventDefault();
    if (!event.repeat) cycleDetailLevel();
    return;
  }
  if (state.view === "chat" && matchesKey(event, "dictate")) {
    event.preventDefault();
    if (!event.repeat && !$("dictation").disabled) dictation.shortcut();
    return;
  }
  const openMenu = transientMenus.find((menu) => menu.open);
  if (event.key === "Escape" && openMenu) {
    openMenu.open = false;
    openMenu.firstElementChild.focus();
    return;
  }
  if (event.key === "Escape") {
    for (const menu of document.querySelectorAll("details.session-menu[open], details.artifact-menu[open]")) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
      return;
    }
    if (codeComposer.open) {
      closeCodeComposer(true);
      return;
    }
    if (slash.open) {
      closeSlash();
      focusComposer();
      return;
    }
    if (mentions.range) {
      closeMentions();
      focusComposer();
      return;
    }
    if (state.view === "chat" && dictation.escape()) {
      event.preventDefault();
      return;
    }
  }
  if (event.key === "Escape" && $("sidebar").classList.contains("open")) {
    closeSidebar();
    return;
  }
  if (matchesKey(event, "escape") && !$("workbench").hidden) {
    event.preventDefault();
    $("workbench-close").click();
    return;
  }
  if (matchesKey(event, "interrupt") && escapeInterrupt.checked && state.run && event.target === promptEditor()) {
    event.preventDefault();
    if (event.repeat || event.isComposing || $("stop").disabled) return;
    const now = performance.now();
    if (pendingEscape?.run === state.run && now - pendingEscape.time <= 600) {
      pendingEscape = null;
      $("stop").click();
    } else {
      pendingEscape = { run: state.run, time: now };
    }
    return;
  }
  if (matchesKey(event, "settings")) {
    event.preventDefault();
    if (!event.repeat && state.boot) settingsUi.openSearch();
    return;
  }
  if (matchesKey(event, "newChat")) { event.preventDefault(); if (!event.repeat) void newChat(true); }
  if (matchesKey(event, "search")) {
    event.preventDefault();
    if (!event.repeat) openCommandPalette();
  }
});
// Session IDs are unique. Unsent new chats use draft:<projectId>. Store
// references only, never clipboard bytes, expanded skills or approval data.
const promptStashes = new Map();
const draftStore = "penguin.draft.v1";
let draftTimer;
let draftWarning = false;
// When each draft last changed, and which ones came from an earlier window.
const draftTimes = new Map();
const restoredDrafts = new Map();
function restoreSavedDrafts() {
  let requeued = 0;
  try {
    const saved = JSON.parse(localStorage.getItem(draftStore) || "[]");
    function valid(draft) {
      return typeof draft?.text === "string" && Array.isArray(draft.context) &&
        draft.context.every(token => Number.isInteger(token?.at) && token.at >= 0 &&
          typeof token.text === "string" && draft.text.slice(token.at, token.at + token.text.length) === token.text &&
          (!token.file || (typeof token.file.path === "string" && typeof token.file.name === "string")));
    }
    for (const [key, draft] of saved) {
      if (typeof key !== "string" || !valid(draft)) continue;
      if (draft.text) state.drafts.set(key, draft.text);
      if (draft.context.length) state.contextDrafts.set(key, draft.context);
      if (Array.isArray(draft.stashes)) {
        const stashes = draft.stashes.filter(valid);
        requeued += stashes.filter(item => item.queued).length;
        if (stashes.length) promptStashes.set(key, stashes.map(({ queued, ...item }) => item));
      }
      if (draft.text || draft.context.length) restoredDrafts.set(key, { text: draft.text, at: draft.updatedAt });
      draftTimes.set(key, { content: JSON.stringify([draft.text, draft.context]), at: draft.updatedAt });
    }
    $("prompt").value = state.drafts.get(composerKey()) ?? "";
    state.drafts.delete(composerKey());
  } catch { /* Local storage may be unavailable or from an older client. */ }
  // A queue never sends by itself after a restart.
  if (requeued) notice(requeued + (requeued === 1 ? " queued follow-up is" : " queued follow-ups are") + " now stashed · Open History to restore.", "info");
}

function refreshRestoredDraft() {
  const key = composerKey();
  const draft = restoredDrafts.get(key);
  if (draft && draft.text !== $("prompt").value) restoredDrafts.delete(key);
  const note = $("draft-restored");
  note.hidden = !restoredDrafts.has(key);
  if (note.hidden) return;
  const minutes = Math.floor((Date.now() - draft.at) / 60000);
  note.firstElementChild.textContent = "Draft restored" + (!Number.isFinite(minutes) ? "" : minutes < 1 ? " · just now"
    : minutes < 60 ? " · " + minutes + " min ago" : minutes < 1440 ? " · " + Math.floor(minutes / 60) + " h ago"
    : " · " + Math.floor(minutes / 1440) + " d ago");
  if (draft.checked) return;
  draft.checked = true;
  // Only references were saved. Say which files are gone before sending.
  for (const token of pendingContext()) {
    if (!token.file) continue;
    const { path, kind } = token.file;
    request("/api/attachments", "POST", { attachments: [{ path, kind }] }).catch(error => {
      if (error.status !== 400 && error.status !== 404) return;
      token.file.missing = true;
      if (composerKey() === key && pendingContext().some(item => item.file === token.file)) renderAttachmentDraft(false);
    });
  }
}
$("draft-discard").onclick = () => {
  restoredDrafts.delete(composerKey());
  restorePrompt({ text: "" });
  $("action-announcement").textContent = "Draft discarded";
};

function scheduleDraftSave() {
  const count = promptStashes.get(composerKey())?.length;
  $("stash-count").textContent = count ? " · " + count + " stashed" : "";
  refreshRestoredDraft();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDrafts, 400);
}

function saveDrafts() {
  if (!state.boot) return;
  const current = composerKey();
  const keys = new Set([...promptStashes.keys(), ...state.contextDrafts.keys(), ...state.drafts.keys(),
    ...[...guidanceCards.values()].filter(card => card.afterRun).map(card => card.session)]);
  keys.delete(current);
  keys.add(current);
  const saved = [];
  function reference({ text, context, stashed, queued }) {
    return { text, stashed, queued, context: context.map(({ at, text, excerpt, file, skill }) =>
      ({ at, text, excerpt, skill, file: file && { path: file.path, id: file.id, name: file.name, kind: file.kind } })) };
  }
  for (const key of keys) {
    const text = key === current ? $("prompt").value : state.drafts.get(key) ?? "";
    const draft = reference({ text, context: state.contextDrafts.get(key) ?? [] });
    const queued = queuedFor(key).map(card => ({ ...card.draft, stashed: true, queued: true }));
    const stashes = [...queued, ...promptStashes.get(key) ?? []].slice(0, 20).map(reference);
    if (!text && !draft.context.length && !stashes.length) {
      draftTimes.delete(key);
      continue;
    }
    const content = JSON.stringify([draft.text, draft.context]);
    if (draftTimes.get(key)?.content !== content) draftTimes.set(key, { content, at: Date.now() });
    saved.push([key, { ...draft, stashes, updatedAt: draftTimes.get(key).at }]);
  }
  try {
    localStorage.setItem(draftStore, JSON.stringify(saved.slice(-200)));
  } catch {
    if (!draftWarning) notice("Drafts could not be saved on this device.", "warning");
    draftWarning = true;
  }
}
window.addEventListener("pagehide", saveDrafts);
let recall;
function clearRecall() {
  if (!recall) return;
  recall = null;
  discardUnusedPastes();
}
function stashPrompt(draft) {
  const key = composerKey();
  const items = promptStashes.get(key) ?? [];
  promptStashes.set(key, [{ ...draft, stashed: true }, ...items].slice(0, 20));
  if (items.length >= 20) discardUnusedPastes();
}

function promptHistory() {
  const items = [...(promptStashes.get(composerKey()) ?? [])];
  if (currentView.running && currentView.sentDraft) items.push(currentView.sentDraft);
  const timeline = state.session?.timeline ?? state.session?.events ?? [];
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i];
    if (item.role !== "user" || item.background || item.reverted || (!item.content && !item.attachments?.length)) continue;
    const text = item.content ?? "";
    items.push({ text, context: (item.attachments ?? []).map(file => ({ file, text: "", at: text.length })) });
  }
  return items;
}

function recallPrompt(direction) {
  const input = $("prompt");
  if (input.selectionStart !== input.selectionEnd || state.picking || codeComposer.open) return false;
  if (direction < 0 && input.value.slice(0, input.selectionStart).includes("\n")) return false;
  if (direction > 0 && input.value.slice(input.selectionEnd).includes("\n")) return false;
  if (recall?.key !== composerKey()) clearRecall();
  if (!recall) {
    if (direction > 0) return false;
    const items = promptHistory();
    if (!items.length) return false;
    recall = { key: composerKey(), original: snapshotPrompt(), items, index: -1 };
  }
  const index = Math.max(-1, Math.min(recall.items.length - 1, recall.index - direction));
  const next = index < 0 ? recall.original : recall.items[index];
  recall.index = index;
  restorePrompt(next);
  if (index < 0) clearRecall();
  return true;
}

function openPromptHistory() {
  if (state.picking || codeComposer.open) return notice("Finish inserting code or context first.", "warning");
  closeMentions();
  closeSlash();
  const key = composerKey();
  const items = promptHistory();
  const search = el("input");
  search.id = "prompt-history-search";
  search.type = "search";
  search.placeholder = "Search prompts and attachments";
  search.ariaLabel = search.placeholder;
  const list = el("select");
  list.id = "prompt-history-list";
  list.size = 6;
  list.ariaLabel = "Prompts in this chat";
  const preview = el("pre", "", "prompt-preview");
  preview.id = "prompt-history-preview";
  preview.setAttribute("aria-live", "polite");
  preview.setAttribute("aria-atomic", "true");
  search.setAttribute("aria-controls", list.id + " " + preview.id);
  list.setAttribute("aria-controls", preview.id);
  const describe = item => [item.text, ...contextFiles(item.context).map(file => file.name)].filter(Boolean).join("\n");
  function update() {
    const item = items[list.value];
    preview.textContent = item ? describe(item) : items.length ? "No matching prompts." : "No messages or stashes in this chat yet.";
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    list.replaceChildren();
    items.forEach((item, index) => {
      const text = describe(item);
      if (text.toLowerCase().includes(query)) list.add(new Option((item.stashed ? "Stashed · " : "") + text.slice(0, 160), String(index)));
    });
    list.selectedIndex = list.options.length ? 0 : -1;
    update();
  }
  search.oninput = filter;
  search.onkeydown = event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    list.selectedIndex = Math.min(list.length - 1, Math.max(0, list.selectedIndex + (event.key === "ArrowDown" ? 1 : -1)));
    update();
  };
  list.onchange = update;
  list.ondblclick = () => $("dialog-form").requestSubmit();
  filter();
  modal("Prompt history", "Restore prompt", () => {
    const item = items[list.value];
    if (!item) throw new Error("Choose a prompt first.");
    if (composerKey() !== key) throw new Error("Chat changed. Reopen prompt history.");
    const current = snapshotPrompt();
    if (current.text || current.context.length) stashPrompt(current);
    clearRecall();
    restorePrompt(item, false);
    $("dialog").addEventListener("close", () => focusComposer(), { once: true });
  }, [search, list, preview], "Restoring a prompt stashes your current draft in this window.");
  search.focus();
}

$("prompt-history").onclick = openPromptHistory;
for (const editor of [inlinePrompt, $("prompt")]) {
  editor.setAttribute("aria-keyshortcuts", ["cycle", "history", "stash"].map(ariaShortcut).join(" "));
}
let pendingEscape = null;
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") pendingEscape = null;
}, true);
window.addEventListener("blur", () => { pendingEscape = null; }, true);
const escapeInterrupt = $("escape-interrupt");
try { escapeInterrupt.checked = localStorage.getItem("penguin.escapeInterrupt") !== "false"; } catch { /* Private window. */ }
escapeInterrupt.onchange = () => {
  try { localStorage.setItem("penguin.escapeInterrupt", String(escapeInterrupt.checked)); }
  catch { notice("Escape preference applies only in this window.", "warning"); }
};

async function cyclePermission() {
  const owner = currentView;
  const runtime = activeRuntime();
  // An earlier shortcut may start another save before this one resumes.
  while (permissionSave && !state.busy && !state.operation) {
    const preset = activePermissionPreset();
    await permissionSave;
    if (owner !== currentView || state.view !== "chat" || runtime !== activeRuntime() || $("dialog").open) return;
    if (!permissionSave && preset !== activePermissionPreset()) return;
  }
  const options = [...$("permission-mode").querySelectorAll("[data-permission]")];
  const next = options[(options.findIndex(option => option.ariaPressed === "true") + 1) % options.length];
  if (!next || next.disabled || state.busy || state.operation) {
    return notice(state.run ? "Permissions are locked until the run ends." : "Wait for the current operation to finish.", "warning");
  }
  // Delegate to the picker so Full Access follows the same confirmation flow.
  next.click();
  if ($("dialog").open) {
    $("dialog").addEventListener("close", () => focusComposer(), { once: true });
  } else {
    focusComposer();
    $("action-announcement").textContent = "Permissions · " + $("permission-label").textContent;
  }
}

let composing = false;
document.addEventListener("compositionstart", () => { composing = true; });
document.addEventListener("compositionend", () => { composing = false; });
for (const editor of [inlinePrompt, $("prompt")]) editor.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.target !== editor) return;
  if (composing || event.isComposing || event.keyCode === 229) return;
  const cycle = !mentions.range && !slash.open && matchesKey(event, "cycle");
  if (cycle || matchesKey(event, "history") || matchesKey(event, "stash")) {
    if (event.repeat || state.picking || codeComposer.open) return;
    event.preventDefault();
    closeMentions();
    closeSlash();
    if (cycle) return cyclePermission();
    if (matchesKey(event, "history")) return openPromptHistory();
    const draft = snapshotPrompt();
    clearRecall();
    if (draft.text || draft.context.length) {
      stashPrompt(draft);
      restorePrompt({ text: "" });
      notice("Draft stashed. Press " + shortcut("stash") + " in an empty composer to restore it.", "success");
    } else {
      const item = promptStashes.get(composerKey())?.shift();
      if (item) restorePrompt(item);
      else notice("No stashed prompts in this chat.", "info");
    }
    return;
  }
  if (event.key === "Enter" && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
  if (!mentions.range && !slash.open && (matchesKey(event, "older") || matchesKey(event, "newer"))) {
    if (recallPrompt(event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
    return;
  }
  if (mentions.range) {
    if (mentions.menu && (event.key === "Escape" || (event.key === "ArrowLeft" && mentions.range.query.endsWith("/")))) {
      event.preventDefault();
      return openPluginMenu();
    }
    if (event.key === "Escape") { event.preventDefault(); closeMentions(); return; }
    if (event.key === "ArrowRight" && mentions.rows[mentions.active]?.menu) {
      event.preventDefault();
      return openPluginMenu(mentions.rows[mentions.active].id);
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const item = mentions.rows[mentions.active];
      if (item) { event.preventDefault(); void selectMention(item); return; }
      if (event.key === "Tab") closeMentions();
      else event.preventDefault();
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const count = mentions.rows.length;
      event.preventDefault();
      if (!count) return;
      mentions.preferred = null;
      mentions.active = (mentions.active + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      promptEditor().setAttribute("aria-activedescendant", `mention-option-${mentions.active}`);
      [...$("mention-palette").querySelectorAll(".mention-item")].forEach((row, index) => {
        row.setAttribute("aria-selected", String(index === mentions.active));
        if (index === mentions.active) row.scrollIntoView({ block: "nearest" });
      });
      return;
    }
  }
  if (slash.open) {
    if (event.key === "ArrowDown") { event.preventDefault(); moveSlashActive(1); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); moveSlashActive(-1); return; }
    if (event.key === "Tab" || event.key === "Enter") {
      const command = slash.items[slash.active];
      if (command) {
        event.preventDefault();
        completeSlash(command);
        return;
      }
      if (event.key === "Tab") { closeSlash(); return; }
    }
    if (event.key === "Escape") { event.preventDefault(); closeSlash(); return; }
  }
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || composing || event.keyCode === 229 || state.view !== "chat") return;
  const override = matchesKey(event, "after") ? "after" : matchesKey(event, "alternate") ? "alternate" : null;
  if (!override && (!matchesKey(event, "send") || !state.boot?.defaults.enterToSend)) return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  const inPrompt = target === $("prompt") || target === inlinePrompt;
  if (document.querySelector("dialog[open], details.session-menu[open], details.artifact-menu[open], [role=dialog]:not([hidden])") ||
      transientMenus.some(menu => menu.open) || $("sidebar").classList.contains("open")) return;
  if (!inPrompt && (target.isContentEditable || target.closest(
    "input, textarea, select, button, a, summary, form, menu, [role=button], [role=menu], [role=menuitem], [role=textbox], #workbench, #activity-panel, #approval"
  ) || slash.open || mentions.range || $("approval").childElementCount || document.querySelector("main").inert)) return;
  if (event.repeat) { event.preventDefault(); return; }
  const action = override === "alternate" && !state.boot?.defaults.enterToSend ? null : override;
  if (submitDraft(action)) event.preventDefault();
});
document.addEventListener("click", (event) => {
  for (const menu of transientMenus) {
    if (!event.composedPath().includes(menu)) menu.open = false;
  }
  for (const menu of document.querySelectorAll("details.session-menu[open], details.artifact-menu[open]")) {
    if (!event.composedPath().includes(menu)) menu.open = false;
  }
  if (codeComposer.open && event.target instanceof Element && !event.target.closest("#code-composer, #insert-code") &&
      !$("code-composer-input").value.trim()) {
    closeCodeComposer(true, false);
  }
  // A clicked palette row may already be replaced. "Choose skill" opens the menu from its dialog.
  const origin = event.composedPath();
  if (!origin.includes($("composer")) && !origin.includes($("skill-picker"))) {
    if (slash.open) closeSlash();
    closeMentions();
  }
  if ($("sidebar").classList.contains("open") && !$("sidebar").contains(event.target) && !$("menu").contains(event.target) &&
      !event.composedPath().includes($("command-palette"))) {
    $("menu").click();
  }
});

const threads = mountThreads({ $, el, button, icon, field, modal, request, notice, state, activeProject, openSession,
  refreshSessions, renderSessions, resetChat, clearChatDrafts, runtimeLogo, runtimeNames, usageTable, tokenUsageTable, formatDuration });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !state.busy && state.sessions.some(item => item.id === state.session?.id && item.unread)) void threads.shown();
});

const workbench = mountWorkbench({ $, modal, syncModalBackground, el, button, statePanel, icon, request, hljs, transientMenus, markdown, notice, formatDuration, serverNow, stopHelper,
  leaveSettings: () => show("chat"),
  browserHost: { element: $("browser-viewport"), tab: "browser" },
  onNavigate: push => { cancelRouteRestore(); updateRoute(push); },
  documents: { field, modal, copyButton, codeLabel, openSession, native: () => state.boot?.native,
    openNote(id, name) {
      show("memory");
      void readNote(id, name);
    },
  },
  repositoryChanged(id, repository) {
    if (activeProject()?.id !== id) return;
    nonGitProject = repository ? undefined : id;
    syncWorktreeButton();
  },
  syncProject: async workspaceChanged => {
    await changeProject();
    if (workspaceChanged && state.session?.id) await refreshChatWorkspace(state.session.id);
  },
  chat: {
    stream, toolActivity, reasoningBlock,
    // Every run in this project can edit the same files, whichever chat it belongs to.
    canRestore: id => state.session?.id === id && !state.busy && !state.operation &&
      ![...runs.values()].some(run => run.sessionId === id || !run.projectId || run.projectId === activeProject()?.id),
    restored(session) {
      if (session?.id === state.session?.id && session?.timeline) {
        const scroll = $("scroll");
        const top = scroll.scrollTop;
        state.session = currentView.session = session;
        renderMessages();
        scroll.scrollTop = top;
      }
      void refreshSessions();
    },
    selection() {
      if (!providerRuntime() || state.session?.settings?.model) return;
      const provider = $("provider").value;
      const model = $("model").value;
      if (provider && model) return { provider, model };
    },
    enterToSend: () => state.boot?.defaults.enterToSend,
    lock(active) {
      if (active) state.tracking++;
      state.busy = state.reviewing = active;
      $("run-status").textContent = active ? "Reviewing changes…" : "";
      syncControls();
    },
    draft(prompt) {
      show("chat");
      const input = $("prompt");
      // Keep any unsent work and require the ordinary composer submission.
      const combined = [input.value, prompt].filter(Boolean).join("\n\n");
      if (combined.length > input.maxLength) {
        notice("Shorten the current draft before adding this fix prompt.");
        return;
      }
      input.value = combined;
      input.dispatchEvent(new Event("input"));
      input.setSelectionRange(input.value.length - prompt.length, input.value.length - prompt.length);
      focusComposer();
      notice("Review the proposed fix prompt and any existing draft or attachments before sending.", "info");
    },
  },
});

document.addEventListener("contextmenu", (event) => {
  const showMenu = window.penguinDesktop?.showContextMenu;
  if (!showMenu || !(event.target instanceof Element)) return;
  const field = event.target.closest("textarea, input");
  const textField = field && !field.disabled && (field instanceof HTMLTextAreaElement ||
    ["text", "search", "url", "tel", "email", "password", "number"].includes(field.type));
  const editable = (textField && !field.readOnly) || event.target.isContentEditable;
  const roles = editable ? ["cut", "copy", "paste", "selectAll"] : ["copy", "selectAll"];
  const actions = roles.map((role) => ({ role }));
  event.preventDefault();
  if (textField) field.focus();
  let { clientX: x, clientY: y } = event;
  if (!x && !y) {
    const bounds = event.target.getBoundingClientRect();
    x = bounds.left;
    y = bounds.bottom;
  }
  void workbench.withMenu(() => showMenu({ x, y, actions })).catch((error) => notice(error.message));
});

// Keep only cursors and the focused run across a reload. Approval arguments,
// typed answers and uncommitted text remain in memory.
const reloadSequences = new Map();
let focusedRunId;
try {
  const saved = JSON.parse(sessionStorage.getItem("penguin-run-cursors") ?? "{}");
  for (const [id, seq] of saved.sequences ?? []) reloadSequences.set(id, seq);
  focusedRunId = saved.focus;
} catch { /* The registry snapshot also works without a saved cursor. */ }
sessionStorage.removeItem("penguin-run-cursors");
window.addEventListener("pagehide", () => {
  for (const id of [...pendingViews.keys()]) saveView(id);
  const sequences = [...runs.values()].filter(view => view.id).map(view => [view.id, view.lastSeq]);
  if (sequences.length) sessionStorage.setItem("penguin-run-cursors", JSON.stringify({
    sequences, focus: state.view === "chat" && currentView.running ? currentView.id : null,
  }));
});

function renderBootFailure(error) {
  const host = $("boot-state");
  if (!host) return;
  $("workspace-name").textContent = "Connection failed";
  $("composer").hidden = true;
  setEmpty(false);
  host.hidden = false;
  host.replaceChildren(statePanel("error", "Could not connect to the local server",
    error?.message || "Check that Code Penguin is still running, then try again.",
    "Retry", () => location.reload()));
}

// First-run setup, the persistent setup card and the "Getting started" checklist.
const onboardingUi = {
  ready: false, wizardOpen: false, checklistOpen: false, step: 0, pending: false,
  status: "", error: "", testResults: new Map(), permissionDraft: null, fullAccessConfirmed: false,
  opener: null, checklistOpener: null,
};
const onboardingStepMeta = [
  { id: "project", label: "Project", title: "Choose a project", text: "Open a folder, pick a recent project, or use the Scratchpad (temporary)." },
  { id: "model", label: "Model", title: "Connect a provider and model", text: "Add a provider, test the connection, and save a default model." },
  { id: "trust", label: "Trust", title: "Review project trust", text: "Project trust enables task hooks, provider routing, security policy, and project skills." },
  { id: "permissions", label: "Permissions", title: "Choose default permissions", text: "New chats inherit this permission preset. Full Access requires explicit confirmation." },
  { id: "first-message", label: "First message", title: "Send a first message", text: "Ask Code Penguin to inspect, explain, or change something in the project." },
];
const onboardingWizardSteps = [
  { key: "project", label: "1 · Project", ids: ["project"] },
  { key: "model", label: "2 · Model", ids: ["model"] },
  { key: "trust", label: "3 · Trust & permissions", ids: ["trust", "permissions"] },
];

function onboardingState() {
  return state.boot?.onboarding ?? null;
}

function onboardingSteps() {
  const ids = onboardingState()?.steps;
  if (!Array.isArray(ids) || !ids.length) return onboardingStepMeta;
  return [...new Set(ids)].filter(id => typeof id === "string").map(id =>
    onboardingStepMeta.find(step => step.id === id) ?? { id, title: id, text: "" });
}

function onboardingDetectedSet() {
  return new Set(state.boot?.onboardingProgress?.detectedSteps ?? []);
}

function onboardingStepDone(id) {
  const effective = state.boot?.onboardingProgress?.effectiveSteps ?? onboardingState()?.completedSteps;
  return Boolean(effective?.includes(id));
}

function onboardingDoneCount() {
  return onboardingSteps().filter((step) => onboardingStepDone(step.id)).length;
}

function firstIncompleteWizardStep() {
  if (!activeProject()) return 0;
  if (!hasConfiguredModel() && onboardingStepDone("project")) return 1;
  const index = onboardingWizardSteps.findIndex((step) => step.ids.some((id) => !onboardingStepDone(id)));
  return index < 0 ? 0 : index;
}

function isScratchProject(project) {
  return project?.scratch === true;
}

function projectLabel(project) {
  return isScratchProject(project) ? "Scratchpad (temporary)" : project?.name ?? "Project";
}

function hasConfiguredModel() {
  return profiles().some(profile => profile.models?.length) || onboardingDetectedSet().has("model");
}

function onboardingPermissionPreset() {
  return onboardingUi.permissionDraft ?? defaultPermissionPreset();
}

function renderChatEmptyState() {
  if (!state.boot) return;
  const project = activeProject();
  const noModel = providerRuntime() && !hasConfiguredModel();
  const empty = $("empty-project");
  empty.textContent = project ? "Start a conversation in " : "Create a project to start a conversation.";
  if (project) empty.append(el("strong", projectLabel(project)), ".");
  $("empty-add-project").hidden = Boolean(project) || !state.boot.native;
  $("empty-open-project").hidden = Boolean(project) || Boolean(state.boot.native);
  $("empty-setup-model").hidden = !project || !noModel;
  $("empty-start-chat").hidden = !project || noModel;
  $("model-setup-banner").hidden = !project || !noModel;
}

let progressRequest = 0;
async function syncOnboarding(patch) {
  const requestId = ++progressRequest;
  const boot = state.boot;
  const result = await request("/api/onboarding?detect=1", patch ? "PATCH" : "GET", patch);
  if (requestId !== progressRequest) return;
  if (boot !== state.boot) {
    if (patch) await syncOnboarding();
    return;
  }
  const { detectedSteps, effectiveSteps, remainingSteps, complete, firstRun, ...stored } = result;
  boot.onboarding = stored;
  boot.onboardingProgress = { detectedSteps, effectiveSteps, remainingSteps, complete, firstRun };
  boot.firstRun = firstRun;
  renderOnboardingSurface();
  if (onboardingUi.checklistOpen) renderOnboardingChecklist();
}

function renderOnboardingSurface() {
  if (!state.boot) return;
  const onboarding = onboardingState();
  const total = onboardingSteps().length;
  const done = onboardingDoneCount();
  const checklist = $("onboarding-checklist-open");
  if (checklist) {
    checklist.hidden = !onboarding;
    checklist.setAttribute("aria-label", `Getting started (${done} of ${total} steps complete)`);
    $("onboarding-progress-label").textContent = onboarding ? `${done}/${total}` : "";
  }
  const host = $("setup-card");
  if (!host) return;
  const skipped = Boolean(onboarding && onboarding.dismissed === true && !onboarding.completedAt && !state.boot.onboardingProgress?.complete && done < total);
  host.hidden = !skipped;
  if (!skipped) {
    host.replaceChildren();
    return;
  }
  const setupText = `${done} of ${total} steps complete. Continue setup or review your checklist.`;
  if (host.childElementCount) {
    host.querySelector("p").textContent = setupText;
    return;
  }
  const copy = el("div", undefined, "setup-card-copy");
  copy.append(el("strong", "Finish setting up Code Penguin"),
    el("p", setupText));
  const actions = el("div", undefined, "onboarding-inline-actions");
  actions.append(
    button("Continue setup", () => openOnboardingWizard({ start: firstIncompleteWizardStep() }), "primary"),
    button("Getting started", () => openOnboardingChecklist(), "quiet-button"));
  host.replaceChildren(copy, actions);
  for (const control of actions.children) control.disabled = !routeReady || navigationLocked() || Boolean(permissionSave);
}

function canOpenSetup() {
  return onboardingUi.ready && !navigationLocked() && !permissionSave &&
    !onboardingUi.pending && !document.querySelector("dialog[open]");
}

function openOnboardingWizard({ start, opener } = {}) {
  if (!canOpenSetup()) return;
  onboardingUi.wizardOpen = true;
  onboardingUi.opener = opener ?? document.activeElement;
  onboardingUi.step = Number.isInteger(start) ? start : firstIncompleteWizardStep();
  onboardingUi.permissionDraft = null;
  onboardingUi.fullAccessConfirmed = false;
  onboardingUi.modelDraft = null;
  onboardingUi.testResults.clear();
  onboardingUi.status = "";
  onboardingUi.error = "";
  $("onboarding").hidden = false;
  renderOnboardingWizard();
  $("onboarding").showModal();
  focusOnboardingStep();
}

function focusOnboardingStep() {
  const heading = $("onboarding-body").querySelector("h2");
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  $("onboarding").querySelector(".onboarding-dialog").scrollTop = 0;
}

function restoreSetupFocus(opener) {
  if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
  if (document.activeElement === document.body) {
    const target = [$("prompt"), $("onboarding-checklist-open"), $("menu")]
      .find(control => !control.disabled && !control.closest("[inert]") && control.checkVisibility());
    target?.focus({ preventScroll: true });
  }
}

function closeOnboardingWizard() {
  onboardingUi.wizardOpen = false;
  onboardingUi.testController?.abort();
  $("onboarding").close();
  $("onboarding").hidden = true;
  $("onboarding-body").replaceChildren();
  restoreSetupFocus(onboardingUi.opener);
  onboardingUi.opener = null;
}

function onboardingStatusLine() {
  const status = $("onboarding-status");
  if (!status) return;
  status.textContent = onboardingUi.error || onboardingUi.status || "";
  status.dataset.state = onboardingUi.error ? "error" : onboardingUi.status ? "success" : "";
}

function renderOnboardingWizard() {
  if (!state.boot || !onboardingUi.wizardOpen) return;
  const previous = document.activeElement;
  const progress = $("onboarding-progress");
  progress.replaceChildren(...onboardingWizardSteps.map((step, index) => {
    const item = el("li", step.label);
    item.dataset.step = step.key;
    if (index === onboardingUi.step) item.setAttribute("aria-current", "step");
    if (step.ids.every((id) => onboardingStepDone(id))) item.dataset.done = "true";
    return item;
  }));
  const back = $("onboarding-back");
  const next = $("onboarding-next");
  const skip = $("onboarding-skip");
  back.hidden = onboardingUi.step === 0;
  back.disabled = onboardingUi.pending;
  skip.disabled = onboardingUi.pending;
  next.disabled = onboardingUi.pending;
  next.textContent = onboardingUi.step === 2 ? "Finish setup" : onboardingUi.step === 0 ? "Next: Model" : "Next: Trust & permissions";
  const project = activeProject();
  if (onboardingUi.step === 0) next.disabled = onboardingUi.pending || !project;
  if (onboardingUi.step === 1 && !hasConfiguredModel()) next.disabled = true;
  const needsFullAccessConfirm = onboardingUi.step === 2 && permissionShell(onboardingPermissionPreset()) === "off" && !onboardingUi.fullAccessConfirmed;
  if (needsFullAccessConfirm) {
    next.disabled = true;
    next.title = "Confirm Full Access before continuing.";
    next.setAttribute("aria-description", next.title);
  } else {
    next.title = onboardingUi.step === 2 ? "Save setup and start using Code Penguin" : "Continue setup";
    next.removeAttribute("aria-description");
  }
  onboardingStatusLine();
  const body = $("onboarding-body");
  body.replaceChildren();
  if (onboardingUi.step === 0) renderOnboardingProjectStep(body);
  else if (onboardingUi.step === 1) renderOnboardingModelStep(body);
  else renderOnboardingTrustStep(body);
  if ($("onboarding").open && !$("dialog").open && (!previous.isConnected || previous.disabled || previous === document.body)) {
    const replacement = previous.id && $(previous.id);
    (replacement && !replacement.disabled ? replacement : $("onboarding").querySelector(".onboarding-dialog")).focus({ preventScroll: true });
  }
}

function renderOnboardingProjectStep(body) {
  body.append(el("h2", "Choose a project"),
    el("p", "Code Penguin reads and edits files inside the selected folder. You can switch projects at any time."));
  const project = activeProject();
  const currentLine = el("p", undefined, "onboarding-note");
  if (project) {
    currentLine.append("Current project: ", el("strong", projectLabel(project)), " · ", project.workspace || "No folder selected");
    if (isScratchProject(project)) currentLine.append(" · Temporary workspace");
  } else currentLine.textContent = "No project selected yet.";
  body.append(currentLine);

  const picker = window.penguinDesktop?.chooseSources;
  if (!picker && state.boot.native) {
    const folder = field("Folder path", "folderPath", onboardingUi.manualPath ?? "", { placeholder: "/path/to/project" });
    folder.classList.add("onboarding-field");
    folder.lastElementChild.id = "onboarding-folder-path";
    folder.lastElementChild.disabled = onboardingUi.pending;
    folder.lastElementChild.oninput = () => { onboardingUi.manualPath = folder.lastElementChild.value; };
    body.append(folder);
  }
  const actions = el("div", undefined, "onboarding-inline-actions");
  if (picker) {
    const choose = button("Open folder…", () => void chooseOnboardingFolder(), "primary");
    choose.id = "onboarding-choose-folder";
    choose.disabled = onboardingUi.pending || !state.boot.native;
    actions.append(choose);
  } else if (state.boot.native) {
    const use = button("Use this folder", () => void openOnboardingFolder(onboardingUi.manualPath ?? ""), "primary");
    use.id = "onboarding-use-folder";
    use.disabled = onboardingUi.pending;
    actions.append(use);
  }
  const newProject = button("New project…", () => {
    projectEditor();
    $("dialog").addEventListener("close", () => {
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
    }, { once: true });
  });
  newProject.id = "onboarding-new-project";
  newProject.disabled = onboardingUi.pending || !state.boot.native;
  if (!state.boot.native) {
    newProject.title = "Available in the desktop app.";
    newProject.setAttribute("aria-description", newProject.title);
  }
  actions.append(newProject);
  body.append(actions);

  const projects = state.boot.projects ?? [];
  const scratch = projects.find(isScratchProject);
  const scratchBox = el("div", undefined, "onboarding-provider");
  const scratchHead = el("header");
  scratchHead.append(el("strong", "Scratchpad (temporary)"));
  scratchBox.append(scratchHead,
    el("p", "A temporary workspace that is not tied to a project folder. Use it for quick experiments; files live outside your projects."));
  const scratchAction = el("div", undefined, "onboarding-inline-actions");
  const scratchButton = button(project && isScratchProject(project) ? "Scratchpad selected" : "Use Scratchpad", () => void selectOnboardingProject(scratch));
  scratchButton.id = "onboarding-scratch";
  scratchButton.disabled = onboardingUi.pending || Boolean(project && isScratchProject(project));
  scratchAction.append(scratchButton);
  scratchBox.append(scratchAction);
  if (scratch) body.append(scratchBox);

  if (projects.length) {
    const list = el("div", undefined, "onboarding-list");
    list.append(el("h3", "Recent projects"));
    for (const item of projects.slice(0, 8)) {
      const row = button("", () => void selectOnboardingProject(item), "onboarding-choice");
      row.type = "button";
      row.dataset.onboardingProject = item.id;
      if (item.id === project?.id) row.setAttribute("aria-current", "true");
      row.disabled = onboardingUi.pending || !state.boot.native;
      row.append(icon("folder"));
      const copy = el("span");
      copy.append(el("strong", projectLabel(item)),
        el("small", isScratchProject(item) ? "Temporary workspace" + (item.workspace ? " · " + item.workspace : "") : item.workspace || "No folder selected"));
      row.append(copy);
      list.append(row);
    }
    body.append(list);
  }
}

async function selectOnboardingProject(project) {
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  onboardingUi.error = "";
  onboardingUi.status = `Selecting ${projectLabel(project)}…`;
  renderOnboardingWizard();
  try {
    if (!project.active) await changeProject("/api/projects/active", "PUT", { id: project.id });
    if (activeProject()?.id !== project.id) throw new Error("Could not switch projects.");
    onboardingUi.status = `${projectLabel(project)} ready.`;
  } catch (error) {
    onboardingUi.error = error.message;
    onboardingUi.status = "";
  } finally {
    onboardingUi.pending = false;
    if (onboardingUi.wizardOpen) renderOnboardingWizard();
  }
}

async function chooseOnboardingFolder() {
  const picker = window.penguinDesktop?.chooseSources;
  if (!picker || onboardingUi.pending) return;
  onboardingUi.pending = true;
  onboardingUi.error = "";
  onboardingUi.status = "Waiting for folder selection…";
  renderOnboardingWizard();
  try {
    const paths = await picker("folder", false, activeProject()?.workspace);
    const path = paths?.[0];
    onboardingUi.pending = false;
    if (!path) {
      onboardingUi.status = "";
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
      return;
    }
    await openOnboardingFolder(path);
  } catch (error) {
    onboardingUi.pending = false;
    onboardingUi.error = error.message;
    onboardingUi.status = "";
    if (onboardingUi.wizardOpen) renderOnboardingWizard();
  }
}

async function openOnboardingFolder(rawPath) {
  const path = String(rawPath ?? "").trim();
  if (!path) {
    onboardingUi.error = "Choose a folder first.";
    onboardingUi.status = "";
    if (onboardingUi.wizardOpen) renderOnboardingWizard();
    return;
  }
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  onboardingUi.error = "";
  onboardingUi.status = "Opening folder…";
  renderOnboardingWizard();
  try {
    const normalized = path.replace(/[\\/]+$/, "");
    let target = (state.boot.projects ?? []).find((project) => project.workspace && project.workspace.replace(/[\\/]+$/, "") === normalized);
    if (target) {
      if (!target.active) await changeProject("/api/projects/active", "PUT", { id: target.id });
    } else {
      const name = path.split(/[\\/]/).filter(Boolean).at(-1) || "Project";
      target = await changeProject("/api/projects", "POST", { name: name.slice(0, 80), workspace: path });
    }
    const project = activeProject();
    if (!target?.workspace || !project || project.id !== target.id || project.workspace !== target.workspace) {
      throw new Error("Could not open the selected folder.");
    }
    onboardingUi.status = `${projectLabel(project)} ready.`;
  } catch (error) {
    onboardingUi.error = error.message;
    onboardingUi.status = "";
  } finally {
    onboardingUi.pending = false;
    if (onboardingUi.wizardOpen) renderOnboardingWizard();
  }
}

async function runOnboardingProviderTest(profile) {
  const controller = new AbortController();
  onboardingUi.testController?.abort();
  onboardingUi.testController = controller;
  for (const [id, result] of onboardingUi.testResults) {
    if (result.state === "loading") onboardingUi.testResults.delete(id);
  }
  onboardingUi.testResults.set(profile.id, { state: "loading", text: "Testing connection…" });
  onboardingUi.status = "Testing connection…";
  onboardingUi.error = "";
  renderOnboardingWizard();
  const result = await testProviderConnection(profile, controller.signal);
  if (controller.signal.aborted || !onboardingUi.wizardOpen) return;
  onboardingUi.testResults.set(profile.id, result);
  if (onboardingUi.step !== 1) return;
  onboardingUi.status = result.state === "active" ? result.text : "";
  onboardingUi.error = result.state === "active" ? "" : result.text;
  renderOnboardingWizard();
  if (document.activeElement === $("onboarding").querySelector(".onboarding-dialog")) {
    $("onboarding-test-" + profile.id)?.focus({ preventScroll: true });
  }
}

function openOnboardingProviderDialog(profile) {
  if (!state.boot?.native || onboardingUi.pending) return;
  if (!onboardingUi.wizardOpen) return providerDialog(profile, { testOnSave: true });
  providerDialog(profile, {
    onSaved(savedProfile) {
      if (!onboardingUi.wizardOpen) return;
      onboardingUi.modelDraft = { provider: savedProfile.id, model: savedProfile.models?.[0] };
      void runOnboardingProviderTest(savedProfile);
      $("dialog").addEventListener("close", () => $("onboarding-default-provider")?.focus(), { once: true });
    },
  });
}

async function saveOnboardingDefault() {
  if (onboardingUi.pending) return false;
  const provider = $("onboarding-default-provider")?.value;
  const model = $("onboarding-default-model")?.value;
  if (!provider || !model) {
    onboardingUi.error = "Choose a provider and model.";
    onboardingStatusLine();
    return false;
  }
  onboardingUi.modelDraft = { provider, model };
  const defaults = state.boot.preferences.defaults ?? {};
  if (provider === defaults.provider && model === defaults.model) return true;
  onboardingUi.pending = true;
  onboardingUi.status = "Saving default model…";
  onboardingUi.error = "";
  renderOnboardingWizard();
  try {
    await save({ kind: "defaults", provider, model, maxTurns: defaults.maxTurns ?? "" });
    onboardingUi.status = `Default model saved: ${model}.`;
    return true;
  } catch (error) {
    onboardingUi.error = error.message;
    onboardingUi.status = "";
    return false;
  } finally {
    onboardingUi.pending = false;
    renderOnboardingWizard();
  }
}

function renderOnboardingModelStep(body) {
  body.append(el("h2", "Connect a provider and model"),
    el("p", "Choose from configured providers, test their connection, and save a default model. You can add more providers later in Settings."));
  const list = profiles();
  if (!list.length) {
    const detected = onboardingDetectedSet().has("model");
    body.append(statePanel("empty", detected ? "Configured model detected" : "No provider configured",
      detected ? `Continue with ${state.boot.defaults.model} or add a provider.`
        : "Add a provider and model IDs. A connection test runs after saving.",
      "Add provider…", () => openOnboardingProviderDialog(),
      { id: "onboarding-no-provider", disabled: !state.boot.native, disabledTitle: "Available in the desktop app." }));
  } else {
    const defaults = onboardingUi.modelDraft ?? state.boot.preferences.defaults ?? {};
    const providerValue = defaults.provider && list.some((item) => item.id === defaults.provider) ? defaults.provider : list[0].id;
    const providerField = field("Default provider", "onboardingProvider", providerValue, {
      choices: list.map((profile) => [profile.id, profile.label]),
    });
    const providerSelect = providerField.lastElementChild;
    providerSelect.id = "onboarding-default-provider";
    providerSelect.disabled = onboardingUi.pending;
    const modelField = field("Default model", "onboardingModel", defaults.model ?? "", {
      choices: modelOptions(providerValue),
    });
    const modelSelect = modelField.lastElementChild;
    modelSelect.id = "onboarding-default-model";
    modelSelect.disabled = onboardingUi.pending;
    choices(modelSelect, modelOptions(providerSelect.value), defaults.model ?? modelOptions(providerSelect.value)[0]?.[0] ?? "");
    modelSelect.onchange = () => {
      onboardingUi.modelDraft = { provider: providerSelect.value, model: modelSelect.value };
    };
    providerSelect.onchange = () => {
      choices(modelSelect, modelOptions(providerSelect.value));
      modelSelect.onchange();
    };
    const defaultsRow = el("div", undefined, "onboarding-defaults");
    defaultsRow.append(providerField, modelField);
    body.append(defaultsRow);
    const actions = el("div", undefined, "onboarding-inline-actions");
    const saveDefault = button("Save default model", () => void saveOnboardingDefault(), "primary");
    saveDefault.id = "onboarding-save-default";
    saveDefault.disabled = onboardingUi.pending;
    const addProvider = button("Add provider…", () => openOnboardingProviderDialog());
    addProvider.id = "onboarding-add-provider";
    addProvider.disabled = onboardingUi.pending || !state.boot.native;
    if (!state.boot.native) {
      addProvider.title = "Available in the desktop app.";
      addProvider.setAttribute("aria-description", addProvider.title);
    }
    actions.append(saveDefault, addProvider);
    body.append(actions);

    for (const profile of list) {
      const card = el("div", undefined, "onboarding-provider");
      card.dataset.onboardingProvider = profile.id;
      const result = onboardingUi.testResults.get(profile.id);
      const header = el("header");
      header.append(el("strong", profile.label));
      if (result) header.append(statusChip(result.state === "loading" ? "needs-setup" : result.state, undefined,
        result.state === "loading" ? "Testing…" : result.state === "active" ? "Connected" : result.state === "unavailable" ? "Unavailable" : "Failed"));
      card.append(header);
      card.append(el("small", profile.baseUrl || "No base URL configured."));
      card.append(el("small", profile.models?.length ? profile.models.join(", ") : "No models listed."));
      const row = el("div", undefined, "onboarding-inline-actions");
      const test = button("Test connection", () => void runOnboardingProviderTest(profile));
      test.id = "onboarding-test-" + profile.id;
      test.dataset.onboardingTest = profile.id;
      test.disabled = onboardingUi.pending || result?.state === "loading";
      const edit = button("Edit", () => openOnboardingProviderDialog(profile));
      edit.disabled = onboardingUi.pending || !state.boot.native || result?.state === "loading";
      if (!state.boot.native) edit.title = "Available in the desktop app.";
      row.append(test, edit);
      card.append(row);
      const status = el("p", undefined, "provider-refresh-status");
      status.setAttribute("role", "status");
      if (result) {
        status.textContent = result.text;
        status.dataset.state = result.state;
      }
      card.append(status);
      body.append(card);
    }
  }
  body.append(el("p", state.boot.keyStorage
    ? "API keys are stored in your system keyring."
    : "The system keyring is unavailable. API keys cannot be stored securely until it is unlocked.", "onboarding-note"));
}

function toggleOnboardingTrust(checkbox) {
  const trust = state.boot.trust;
  const path = trust?.workspace;
  const trusted = checkbox.checked;
  checkbox.checked = Boolean(trust?.trusted);
  const project = activeProject();
  if (!path || onboardingUi.pending || !project?.workspace || isScratchProject(project)) return;
  modal(trusted ? "Trust this folder and its subfolders?" : "Revoke folder trust?",
    trusted ? "Trust folder" : "Revoke trust", async () => {
      if (activeProject()?.id !== project.id || state.boot.trust?.workspace !== path) {
        throw new Error("The project changed. Review the current folder.");
      }
      await request("/api/trust", "PATCH", { path, trusted, ...(trusted ? { confirm: true } : {}) });
      await reloadBoot();
      onboardingUi.fullAccessConfirmed = false;
      onboardingUi.error = "";
      onboardingUi.status = state.boot.trust?.trusted === trusted
        ? (trusted ? "Project trusted. Changes apply from the next run." : "Project trust revoked.")
        : "Trust is managed by a parent folder or the environment.";
      renderOnboardingWizard();
      $("dialog").addEventListener("close", () => $("onboarding-trust")?.focus(), { once: true });
    }, [el("strong", path)], trusted
      ? "Project hooks, MCP servers, skills, provider routing and security overrides can run in this folder and its subfolders."
      : "This change also affects projects that inherit trust from this folder.");
}

function renderOnboardingTrustStep(body) {
  body.append(el("h2", "Trust and permissions"),
    el("p", "Review what this project can run and choose the default permission level for new chats."));
  const trust = state.boot.trust ?? null;
  const trustBox = el("div", undefined, "onboarding-provider");
  const trustHead = el("header");
  trustHead.append(el("strong", "Project trust"));
  if (trust) trustHead.append(statusChip(trust.trusted ? "active" : "needs-trust", trust.trusted ? undefined : "untrusted",
    trust.trusted ? "Trusted" : "Not trusted"));
  trustBox.append(trustHead);
  trustBox.append(el("p", trust ? trustDescription(trust) : "Project trust is unavailable for this project."));
  trustBox.append(el("p", "Trusting a folder enables project hooks, provider routing, security policy, and project skills. Changes apply from the next run."));
  const project = activeProject();
  const scratch = isScratchProject(project);
  const path = project?.workspace && trust?.workspace;
  if (path) trustBox.append(el("strong", path));
  const lockTrust = scratch || !path || trust.environment || trust.source === "parent" || (trust.trusted && !trust.canRevoke);
  const checkLabel = el("label", undefined, "onboarding-check");
  const trustCheck = el("input");
  trustCheck.type = "checkbox";
  trustCheck.id = "onboarding-trust";
  trustCheck.name = "onboardingTrust";
  trustCheck.checked = Boolean(trust?.trusted);
  trustCheck.disabled = onboardingUi.pending || lockTrust;
  trustCheck.onchange = () => void toggleOnboardingTrust(trustCheck);
  let trustLabel = "I trust this folder and its subfolders to run project code.";
  if (scratch) trustLabel = "Trust cannot be changed for the temporary Scratchpad.";
  else if (lockTrust && trust?.trusted) {
    trustLabel = trust.environment ? "Trusted by the launcher or environment. This cannot be revoked here." : "Trust is inherited from a parent folder.";
  }
  checkLabel.append(trustCheck, el("span", trustLabel));
  trustBox.append(checkLabel);
  if (!path) trustBox.append(el("small", "Select a project folder to configure trust."));
  body.append(trustBox);

  const permBox = el("div", undefined, "onboarding-provider");
  const permHead = el("header");
  permHead.append(el("strong", "Default permissions for new chats"));
  const draft = onboardingPermissionPreset();
  permHead.append(statusChip("active", undefined, "Saved: " + (permissionPresets.find(([id]) => id === defaultPermissionPreset())?.[1] ?? defaultPermissionPreset())));
  permBox.append(permHead);
  const presets = el("div", undefined, "onboarding-presets");
  for (const [id, label, , description] of permissionPresets) {
    const option = el("label", undefined, "onboarding-preset");
    const radio = el("input");
    radio.type = "radio";
    radio.id = "onboarding-permission-" + id;
    radio.name = "onboardingPermission";
    radio.value = id;
    radio.checked = draft === id;
    radio.disabled = onboardingUi.pending || !state.boot.native;
    radio.onchange = () => {
      onboardingUi.permissionDraft = id;
      onboardingUi.fullAccessConfirmed = false;
      onboardingUi.error = "";
      renderOnboardingWizard();
    };
    const copy = el("span");
    copy.append(el("strong", label), el("small", description));
    option.append(radio, copy);
    presets.append(option);
  }
  permBox.append(presets);
  if (permissionShell(draft) === "off") {
    permBox.append(el("p", "This preset disables shell isolation and routine approval prompts for new chats across all runtimes.", "onboarding-danger"));
    const confirmLabel = el("label", undefined, "onboarding-check");
    const confirm = el("input");
    confirm.type = "checkbox";
    confirm.id = "onboarding-full-access-confirm";
    confirm.checked = onboardingUi.fullAccessConfirmed;
    confirm.disabled = onboardingUi.pending;
    confirm.onchange = () => { onboardingUi.fullAccessConfirmed = confirm.checked; if (onboardingUi.wizardOpen) renderOnboardingWizard(); };
    confirmLabel.append(confirm, el("span", "I understand and confirm Full Access as the default for new chats."));
    permBox.append(confirmLabel);
  }
  body.append(permBox);
  body.append(el("p", state.boot.keyStorage
    ? "System keyring available: provider credentials can be stored securely."
    : "System keyring unavailable: provider credentials cannot be saved securely until it is unlocked.", "onboarding-note"));
}

async function skipOnboarding() {
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  onboardingUi.error = "";
  onboardingUi.status = "Skipping setup…";
  renderOnboardingWizard();
  try {
    await syncOnboarding({ dismissed: true });
    onboardingUi.pending = false;
    onboardingUi.status = "";
    closeOnboardingWizard();
    renderChatEmptyState();
    notice("Setup skipped. Continue anytime in Settings → About → Getting started.", "info");
  } catch (error) {
    onboardingUi.pending = false;
    closeOnboardingWizard();
    notice(`Could not save your setup preference. Setup may open again on restart. ${error.message}`);
  }
}

async function finishOnboarding() {
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  onboardingUi.error = "";
  onboardingUi.status = "Finishing setup…";
  renderOnboardingWizard();
  try {
    const project = activeProject();
    if (!project) throw new Error("Choose a project or the Scratchpad to continue.");
    if (!hasConfiguredModel()) throw new Error("Add a provider and model to continue, or skip setup for now.");
    const preset = onboardingPermissionPreset();
    const savedPreset = defaultPermissionPreset();
    const full = permissionShell(preset) === "off";
    if (full && !onboardingUi.fullAccessConfirmed) {
      throw new Error("Confirm Full Access before saving it as the default.");
    }
    const permissionsDetected = onboardingDetectedSet().has("permissions");
    if (state.boot.native && (preset !== savedPreset || !permissionsDetected)) {
      await request("/api/preferences", "PUT", {
        kind: "permissionPreset", preset, ...(full ? { confirmFullAccess: true } : {}),
      });
      if (state.boot.preferences?.defaults) state.boot.preferences.defaults.permissionPreset = preset;
    }
    const addSteps = ["model"];
    if (project.workspace && !isScratchProject(project)) {
      addSteps.unshift("project");
      if (state.boot.trust?.trusted) addSteps.push("trust");
    }
    if (state.boot.native || permissionsDetected) addSteps.push("permissions");
    await syncOnboarding({ addSteps, completed: true, dismissed: false });
    onboardingUi.pending = false;
    onboardingUi.status = "";
    closeOnboardingWizard();
    renderChatEmptyState();
    notice("Setup complete. View your checklist in Settings → About.", "success");
    void reloadBoot().catch((error) => notice(error.message));
  } catch (error) {
    onboardingUi.pending = false;
    onboardingUi.error = error.message;
    onboardingUi.status = "";
    if (onboardingUi.wizardOpen) renderOnboardingWizard();
  }
}

function openOnboardingChecklist(opener) {
  if (!onboardingState() || !canOpenSetup()) return;
  onboardingUi.checklistOpen = true;
  onboardingUi.checklistOpener = opener ?? document.activeElement;
  $("onboarding-checklist").hidden = false;
  $("onboarding-checklist-status").textContent = "";
  renderOnboardingChecklist();
  $("onboarding-checklist").showModal();
  void syncOnboarding().catch(error => { $("onboarding-checklist-status").textContent = error.message; });
  $("onboarding-checklist").querySelector(".onboarding-dialog")?.focus({ preventScroll: true });
}

function closeOnboardingChecklist() {
  if (onboardingUi.pending) return;
  onboardingUi.checklistOpen = false;
  $("onboarding-checklist").close();
  $("onboarding-checklist").hidden = true;
  const opener = onboardingUi.checklistOpener;
  onboardingUi.checklistOpener = null;
  restoreSetupFocus(opener);
}

async function toggleOnboardingStep(id, done) {
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  $("onboarding-checklist-status").textContent = "";
  renderOnboardingChecklist();
  try {
    await syncOnboarding(done ? { addSteps: [id] } : { removeSteps: [id] });
  } catch (error) {
    $("onboarding-checklist-status").textContent = error.message;
  } finally {
    onboardingUi.pending = false;
    renderOnboardingChecklist();
    $("onboarding-step-" + id)?.focus({ preventScroll: true });
  }
}

function renderOnboardingChecklist() {
  if (!state.boot || !onboardingUi.checklistOpen) return;
  const body = $("onboarding-checklist-body");
  const list = el("ul", undefined, "onboarding-step-list");
  const detectedSteps = onboardingDetectedSet();
  for (const step of onboardingSteps()) {
    const done = onboardingStepDone(step.id);
    const detected = detectedSteps.has(step.id);
    const item = el("li", undefined, "onboarding-step-item");
    item.dataset.step = step.id;
    item.dataset.done = String(done);
    const input = el("input");
    input.type = "checkbox";
    input.id = "onboarding-step-" + step.id;
    input.dataset.onboardingStep = step.id;
    input.checked = done;
    input.disabled = onboardingUi.pending || detected;
    if (detected) {
      input.title = "Detected automatically from your current setup.";
      input.setAttribute("aria-description", input.title);
    }
    input.onchange = () => void toggleOnboardingStep(step.id, input.checked);
    const label = el("label");
    label.htmlFor = input.id;
    label.append(el("strong", step.title), el("small", detected ? step.text + " · Detected automatically" : step.text));
    item.append(input, label);
    list.append(item);
  }
  const focused = body.contains(document.activeElement) ? document.activeElement.id : "";
  body.replaceChildren(list);
  if (focused) $(focused)?.focus({ preventScroll: true });
  const dismiss = $("onboarding-checklist-dismiss");
  const complete = $("onboarding-checklist-complete");
  const reopen = $("onboarding-checklist-reopen");
  dismiss.disabled = complete.disabled = reopen.disabled = onboardingUi.pending;
  const onboarding = onboardingState();
  const allDone = onboardingSteps().every((step) => onboardingStepDone(step.id));
  dismiss.textContent = allDone ? "Dismiss (all steps done)" : "Dismiss checklist";
  complete.textContent = onboarding?.completedAt ? "Setup completed" : "Mark setup complete";
  complete.disabled = Boolean(onboarding?.completedAt) || onboardingUi.pending;
}

async function dismissChecklist() {
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  renderOnboardingChecklist();
  try {
    const allDone = onboardingSteps().every((step) => onboardingStepDone(step.id));
    await syncOnboarding({ dismissed: true, ...(allDone ? { completed: true } : {}) });
    onboardingUi.pending = false;
    closeOnboardingChecklist();
    notice("Checklist dismissed.", "info");
  } catch (error) {
    onboardingUi.pending = false;
    $("onboarding-checklist-status").textContent = error.message;
    if (onboardingUi.checklistOpen) renderOnboardingChecklist();
  }
}

async function completeChecklist() {
  if (onboardingUi.pending) return;
  onboardingUi.pending = true;
  renderOnboardingChecklist();
  try {
    await syncOnboarding({ completed: true, dismissed: false });
    onboardingUi.pending = false;
    closeOnboardingChecklist();
    notice("Setup marked complete.", "success");
  } catch (error) {
    onboardingUi.pending = false;
    $("onboarding-checklist-status").textContent = error.message;
    if (onboardingUi.checklistOpen) renderOnboardingChecklist();
  }
}

$("onboarding-checklist-open").onclick = (event) => openOnboardingChecklist(event.currentTarget);
$("onboarding-checklist-close").onclick = closeOnboardingChecklist;
$("onboarding-checklist-dismiss").onclick = () => void dismissChecklist();
$("onboarding-checklist-complete").onclick = () => void completeChecklist();
$("onboarding-checklist-reopen").onclick = () => {
  closeOnboardingChecklist();
  openOnboardingWizard({ start: firstIncompleteWizardStep(), opener: $("onboarding-checklist-open") });
};
$("empty-setup-model").onclick = $("composer-setup-model").onclick = () => openOnboardingProviderDialog();
$("empty-start-chat").onclick = () => {
  show("chat");
  focusComposer();
};
$("empty-open-project").onclick = event => {
  event.stopPropagation();
  $("breadcrumb-project").click();
};
$("onboarding-skip").onclick = () => void skipOnboarding();
$("onboarding-back").onclick = () => {
  if (onboardingUi.pending) return;
  onboardingUi.fullAccessConfirmed = false;
  onboardingUi.step = Math.max(0, onboardingUi.step - 1);
  onboardingUi.error = "";
  onboardingUi.status = "";
  renderOnboardingWizard();
  focusOnboardingStep();
};
$("onboarding-next").onclick = async () => {
  if (onboardingUi.pending) return;
  if (onboardingUi.step === 1 && profiles().length && !(await saveOnboardingDefault())) return;
  if (onboardingUi.step < 2) {
    onboardingUi.error = "";
    onboardingUi.status = "";
    onboardingUi.step += 1;
    renderOnboardingWizard();
    focusOnboardingStep();
    return;
  }
  await finishOnboarding();
};
// A single native close request can reach both a nested dialog and its parent.
// The setup dialogs handle their own Escape key and keep Tab inside the step.
for (const dialog of [$("onboarding"), $("onboarding-checklist")]) {
  dialog.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || $("dialog").open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (dialog === $("onboarding")) void skipOnboarding();
      else closeOnboardingChecklist();
    } else if (event.key === "Tab") {
      const controls = [...dialog.querySelectorAll("button:enabled, input:enabled, select:enabled")]
        .filter(control => control.getClientRects().length && (control.type !== "radio" || control.checked));
      const first = controls[0];
      const last = controls.at(-1);
      const current = document.activeElement;
      if (!first || (event.shiftKey ? current === first || !controls.includes(current) : current === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  });
}

const desktopReady = reloadBoot().then(async () => {
  const id = activeProject()?.id;
  await Promise.all([refreshSessions(), refreshMemory(), restoreRuns()]);
  reloadSequences.clear();
  const focused = runs.get(focusedRunId);
  const route = id && state.boot?.viewState?.projectId === id ? state.boot.viewState : null;
  routeReady = true;
  // On reload, restore the workbench tab and file from the route or durable view
  // state, while an explicitly collapsed panel stays collapsed.
  if (location.hash) {
    const hashed = hashRoute();
    const saved = route && (!hashed.projectId || hashed.projectId === route.projectId) ? route : null;
    const state = history.state;
    const collapsed = Boolean(state && typeof state === "object" &&
      "workbenchTab" in state && !state.workbenchTab && !state.filePath);
    if (saved && !collapsed) {
      if (!hashed.workbenchTab && !hashed.filePath && hashed.details === undefined) {
        hashed.workbenchTab = saved.workbenchTab;
        hashed.filePath = saved.filePath;
      } else if (hashed.workbenchTab && !hashed.filePath && saved.workbenchTab === hashed.workbenchTab) {
        hashed.filePath = saved.filePath;
      }
    }
    const restoreWorkbench = Boolean(hashed.workbenchTab || hashed.filePath || hashed.details);
    await restoreRoute(hashed, { restoreWorkbench });
  }
  else if (focused?.sessionId && focused.projectId === activeProject()?.id && !state.session) await openSession(focused.sessionId);
  else if (route?.view && route.projectId === activeProject()?.id && !state.session) {
    await restoreRoute(route, { restoreWorkbench: Boolean(route.workbenchTab || route.filePath) });
  }
  else updateRoute();
  onboardingUi.ready = true;
  syncControls();
  if (!runs.size && state.boot.firstRun && !onboardingState()?.dismissed && !onboardingState()?.completedAt) openOnboardingWizard();
}).catch((error) => {
  if (!state.boot) renderBootFailure(error);
  notice(error.message);
});
window.penguinDesktop?.onFocusRun?.(async target => {
  await desktopReady;
  await focusRun(target);
});
