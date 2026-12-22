/// <reference lib="es2023.array" />
// The chat transcript: messages, tool rows, response variants and the follow-up queue.
// Interfaces below describe only what this module uses of its (still untyped) dependencies.
import type { marked as Marked } from "marked";
import type { BackgroundMarker } from "../core/guidance.js";
import type { SubagentDisplay, ToolDisplay, ToolDisplayOutput, ToolDisplayStatus } from "../core/tool-display.js";
import type { CheckpointRestoreRecord, SessionEvent } from "../sessions/index.js";
import type { responseVariants as ResponseVariants } from "../sessions/variants.js";
import type { SourceReference } from "../sources.js";
import type { ChatCommand } from "./chat.js";
import type { SubagentState } from "./run-subagents.js";

type Severity = "error" | "success" | "info" | "warning";
type Notice = (message: string, severity?: Severity) => void;
type CreateElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) => HTMLElementTagNameMap[K];
type CreateButton = (label: string | undefined, action: (event: MouseEvent) => unknown, cls?: string) => HTMLButtonElement;
type CreateIcon = (name: string) => SVGSVGElement;
type Request = <T>(path: string, method?: string, data?: unknown) => Promise<T>;

/** Controls whose element type matters here. Any other ID yields a plain element. */
interface ControlIds {
  prompt: HTMLTextAreaElement;
  provider: HTMLSelectElement;
  model: HTMLSelectElement;
  "run-auto": HTMLInputElement;
  stop: HTMLButtonElement;
}
interface ElementLookup {
  <K extends keyof ControlIds>(id: K): ControlIds[K];
  (id: string): HTMLElement;
}

/** `dataset` turns numbers into strings when they are written. */
type WritableDataset = Record<string, string | number | undefined>;

// Saved chat data

/** Model metadata as `latestModel` and saved events report it. */
interface ResponseModel {
  providerId?: string;
  providerName?: string;
  providerProfileId?: string;
  requestedModel?: string;
  actualModel?: string;
}

interface ToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
  display?: ToolDisplay;
}

interface ChatEvent extends SessionEvent {
  id?: string;
  injected?: boolean;
  runtimeState?: string;
  stopReason?: string;
  turns?: number;
  responseModel?: string | ResponseModel;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

interface VariantState { selected: number; count: number }
interface SavedActivity { id: string; display: ToolDisplay }
type TimelineAction = "copy" | "edit" | "fork" | "regenerate";
type MessageAction = TimelineAction | "quote" | "revert";

interface TimelineItem {
  id: string;
  sessionId?: string;
  eventIndex: number;
  role: "user" | "assistant" | "tool" | "system";
  content?: string;
  timestamp: string;
  turnId?: string;
  runtime?: string;
  runtimeHandoff?: boolean;
  runtimeInterrupted?: boolean;
  reasoning?: string;
  responseModel?: string | ResponseModel;
  actions?: TimelineAction[];
  variants?: VariantState;
  command?: { name: string; skillId?: string };
  guidance?: { id: string };
  background?: BackgroundMarker;
  attachments?: SourceReference[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  display?: ToolDisplay;
  activities?: SavedActivity[];
  changes?: unknown;
}
type VariantItem = TimelineItem & { variants: VariantState };
type SavedActivitiesItem = TimelineItem & { activities: SavedActivity[] };

interface ModelChoice { model?: string; effort?: string }
interface DividerSettings {
  runtimeSelection?: ModelChoice | null;
  runtimeConfiguration?: ModelChoice;
  model?: ModelChoice | null;
  reasoning?: string;
}

interface ChatSession {
  id: string;
  branchType?: "fork" | "edit" | "regenerate";
  events: ChatEvent[];
  timeline?: TimelineItem[];
  activity?: SavedConversationActivity;
  runtimeSegments: Array<{ startEventIndex: number; label: string; settings: DividerSettings }>;
}

interface PluginSummary {
  id: string;
  kind: string;
  name?: string;
  displayName?: string;
  iconUrl?: string;
  commands?: Array<{ name: string; skillId: string }>;
  skills?: Array<{ id: string }>;
  agents?: Array<{ name: string }>;
  mcpServers?: Array<{ name: string }>;
}

interface RendererState {
  boot?: { plugins: PluginSummary[] } | null;
  session?: ChatSession | null;
  commands: ChatCommand[];
  view: string;
  busy: boolean;
  steer: boolean;
  picking?: unknown;
  operation?: unknown;
  run?: string | null;
  liveModel?: ResponseModel | null;
  tracking: number;
}

// Activity

interface HelperEntry {
  kind: "task" | "assistant" | "tool";
  text?: string;
  name?: string;
  display?: ToolDisplay;
}

/** A helper from the live stream or a saved row. `state` refines the status "running". */
interface HelperAgent extends Omit<SubagentDisplay, "id"> {
  id: string;
  state?: SubagentState;
  activity?: string;
  startedAt?: string | number;
  finishedAt?: string;
  canStop?: boolean;
  entries?: HelperEntry[];
}

interface ActivityLink { id?: string; title?: string; host?: string; url: string }
interface SavedConversationActivity {
  sources?: ActivityLink[];
  subagents?: Array<Pick<HelperAgent, "id" | "name" | "status">>;
}

interface ConversationActivity {
  sources: Map<string, ActivityLink>;
  agents: Map<string, HelperAgent>;
  turns?: TurnReview[];
  restores?: CheckpointRestoreRecord[];
}

type ToolStream = string | ToolDisplayOutput;
interface ToolStreams { stdout?: ToolStream; stderr?: ToolStream; output?: ToolStream }

/** What the document and pull request tools return. */
interface DocumentResult {
  artifactId?: string;
  draftId?: string;
  title?: string;
  action?: "created" | "updated" | "unchanged";
  url?: string;
  compareUrl?: string;
}

/** One tool row. The run cockpit and the replay keep their own notes on it. */
interface ToolRow {
  row: HTMLDetailsElement;
  bash: boolean;
  describe(input?: Record<string, unknown>): void;
  set(text: string, content?: unknown, failed?: boolean, detail?: string | false, durationMs?: number): void;
  update(display: ToolDisplay, content?: unknown): void;
  showHelper(agent: HelperAgent): void;
  showStreams(streams: ToolStreams): void;
  documentResult(content: unknown): void;
  showCapture: false | ((content: unknown, outcome?: string) => void);
  call?: ToolCall;
  finished?: boolean;
  proposedAt?: number;
}

/** Evidence that a turn used a plugin: a command, a tool call or an attached skill. */
interface PluginEvent {
  /** The call ID, or the row of a live call without one. */
  id?: string | Element;
  command?: { name: string; skillId?: string };
  name?: string;
  args?: Record<string, unknown>;
  display?: ToolDisplay;
}
interface PluginUse {
  chip: HTMLButtonElement;
  count: HTMLElement;
  inMessage: boolean;
  capabilities: Set<string>;
  calls: Set<string | Element | PluginEvent>;
}

// Transcript

interface Turn {
  section: HTMLElement;
  block?: HTMLElement;
  header?: HTMLElement;
  label?: string;
  plugins?: Map<string, PluginUse>;
  pluginList?: HTMLDetailsElement;
}

interface TurnReview {
  start?: number;
  end?: number;
  eventIndex?: number;
  prompt?: string;
  section?: HTMLElement;
  changes: unknown[];
}

/** A finished turn that a later render can keep as it is. */
interface SealedTurn {
  turn: Turn;
  review: TurnReview;
  runtime: string;
  entries: TimelineItem[];
  end: number;
  models: Array<string | undefined>;
}

type UserItem = Pick<TimelineItem, "id" | "turnId">;
interface ConversationTurns {
  reset(retained?: readonly SealedTurn[]): void;
  resolve(id?: string): Turn;
  user(item: UserItem, node: Node | null): void;
  assistant(turn: Turn, runtime?: string, label?: string): HTMLElement;
  divider(node: Node): void;
}

interface MessageBody { key: string; text: string; nodes: Element[] }
type MessageBodies = ReadonlyMap<number, MessageBody>;
interface MessageNodeOptions {
  completed?: boolean | "";
  final?: boolean;
  previous?: MessageBodies;
}

interface ReasoningState { open: boolean; visible?: boolean; top: number; focused: boolean }
/** The streamed placeholder that a committed response replaces. */
interface PendingResponse { node: Element; details?: HTMLElement | null }
interface VariantUndo { sessionId: string | undefined; eventIndex: number; variant: number; original: number }

// Composer and queue

interface PromptDraft { text: string; context?: unknown[] }
interface QueueControls { controls: HTMLElement; up: HTMLButtonElement; down: HTMLButtonElement; send: HTMLButtonElement }
interface GuidanceCard {
  id: string;
  node: HTMLElement;
  action: HTMLButtonElement;
  text: string;
  session?: string;
  status?: string;
  draft?: PromptDraft;
  afterRun?: boolean;
  starting?: boolean;
  order?: number;
  queue?: QueueControls;
}
type GuidanceCards = Map<string, GuidanceCard>;

interface GuidanceQueue {
  show(): void;
  reconcile(timeline?: readonly TimelineItem[]): void;
}
type GuidanceDeps = Pick<ChatRendererDeps, "$" | "el" | "button" | "state" | "request" | "syncDraft" | "snapshotPrompt" |
  "restorePrompt" | "contextFiles" | "discardUnusedPastes"> & {
    cards: GuidanceCards;
    notice: Notice;
    announce(text: string): void;
  };

/** How a run ended when it did not simply finish. Shown by the run note. */
interface RunLimits {
  limit?: object | null;
  paused?: { turns?: number; skippedToolCalls: number } | null;
  loopGuard?: boolean;
  error?: string;
  info?: string;
}
interface RunOutcome extends RunLimits { status: string; timing: string }

interface ConversationView extends RunLimits {
  messages: HTMLElement;
  status: HTMLElement;
  timing: HTMLElement;
  approval: HTMLElement;
  activity: ConversationActivity;
  approvals: Map<string, unknown>;
  turns: ConversationTurns;
  guidance: GuidanceQueue;
  steer: boolean;
  sealed?: SealedTurn[];
  sessionId?: string;
  pendingApprovals?: number;
  running?: boolean;
  finished?: boolean;
  completed?: boolean;
  restored?: boolean;
  stopping?: boolean;
  preview?: HTMLElement | null;
  id?: string | null;
  options?: { provider?: string; model?: string };
  liveModel?: ResponseModel | null;
}

// Markdown

interface ChatMarkdown {
  rawCardIndexes(root: Element): number[];
  restoreRawCards(root: Element, indexes?: readonly number[]): void;
  renderChatContent(container: Element, text: string, assistant: boolean, streaming?: boolean, messageKey?: string | null): void;
  markdown(text: string): HTMLElement;
  codeLines(text: string, language?: string, kind?: string): HTMLElement;
  codeLabel(language?: string): HTMLElement;
  codeWindow(raw: string, info?: string, streaming?: boolean, output?: Element): HTMLElement;
  standaloneCode(tokens: ReturnType<typeof Marked.lexer>): HTMLElement;
}
type ChatMarkdownDeps = Pick<ChatRendererDeps, "$" | "el" | "button" | "icon" | "state" | "hljs" | "notice" | "modal" |
  "activeProject" | "activePermissionPreset" | "composerKey" | "safeFenceFor" | "syncDraft" | "focusComposer" |
  "openCodeComposer" | "insertCodeBlock" | "workbench" | "codeComposer"> & {
    copyIcon(source: () => string, label: string): HTMLButtonElement;
  };

type Keyed<T> = [key: string | undefined, value: T];
type WorkerState = [label: string, icon: string];
type DiffLine = [sign: " " | "+" | "-", text: string];
type Choice = [value: string, label: string];

export interface ChatRendererDeps {
  $: ElementLookup;
  el: CreateElement;
  button: CreateButton;
  icon: CreateIcon;
  state: RendererState;
  request: Request;
  notice: Notice;
  modal(title: string, action: string, submit: (form: FormData) => unknown, fields?: Node[], description?: string): void;
  field(label: string, name: string, value?: string, options?: { choices?: Choice[] }): HTMLElement;
  choices(select: HTMLSelectElement, values: Choice[], preferred?: string): void;
  show(view: string): void;
  pretty(value: unknown): string | undefined;
  describeDisabled(control: HTMLElement, reason: string): void;
  prependPluginIcon(parent: Element, url: string, cls: string): void;

  marked: Pick<typeof Marked, "lexer">;
  hljs: {
    getLanguage(name: string): unknown;
    highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
  };
  createChatMarkdown(deps: ChatMarkdownDeps): ChatMarkdown;
  codeOnly(tokens: ReturnType<typeof Marked.lexer>): boolean;
  displayText(value: unknown): string;

  mountTurnRail(options: { el: CreateElement; chat: HTMLElement; scroll: HTMLElement; inner: HTMLElement }):
    { sync(): void; layout(): void };
  conversationTurns(root: HTMLElement, el: CreateElement, heading: (model?: string, runtime?: string) => HTMLElement): ConversationTurns;
  retainedTurns(saved: readonly SealedTurn[] | undefined, root: HTMLElement, timeline: readonly TimelineItem[],
    models: ReadonlyMap<number, string>, runtime: string): SealedTurn[];
  toolOutcome(value: unknown, bash: boolean): { label: string; detail?: string; output?: string };
  screenshotInfo(content: unknown, outcome?: string): string | undefined;

  activityIcons: Record<string, string>;
  activityDisclosures(root: HTMLElement): () => void;
  addActivityTime(group: HTMLElement, ms: number): void;
  ansiOutput(source: string, el: CreateElement): HTMLPreElement;
  appendActivity(block: HTMLElement, row: HTMLDetailsElement, el: CreateElement, icon: CreateIcon): HTMLDetailsElement;
  appendReasoning(group: HTMLDetailsElement, details: HTMLDetailsElement): void;
  backgroundDelivery(marker: BackgroundMarker, agents: ReadonlyMap<string, HelperAgent>):
    { label: string; results: Array<{ name: string; status: string; text: string }> };
  conversationActivity(saved?: SavedConversationActivity): ConversationActivity;
  elapsedTime(timer: HTMLElement): number | undefined;
  formatDuration(ms?: number): string;
  helperDetail(el: CreateElement, agent: HelperAgent, formatDuration: (ms?: number) => string): HTMLElement;
  openActivity(block: HTMLElement, el: CreateElement, icon: CreateIcon, before?: Element): HTMLDetailsElement;
  placeDocument(row: HTMLElement, id: string, card: HTMLElement): void;
  presentTense(label: string): string;
  refreshActivity(row: HTMLElement, el: CreateElement, icon: CreateIcon): void;
  responseDiff(before: string, after: string): DiffLine[];
  sourceLink(el: CreateElement, source: ActivityLink): HTMLAnchorElement;
  startActivity(group: HTMLElement, action: string, startedAt?: number): void;
  testSummary(output: string): { passed: number; failed: number; skipped?: number; durationMs?: number } | undefined;
  toolLifecycle(state: string): string;
  responseVariants: typeof ResponseVariants;
  guidanceQueue(deps: GuidanceDeps): GuidanceQueue;

  formatModelName(name: string): string;
  latestModel(events: readonly ChatEvent[]): ResponseModel | null;
  displayResponseIdentity(model: ResponseModel): string;
  modelOptions(provider: string): Choice[];
  renderModel(): void;
  chatFind: { close(): void };
  activeProject(): { id: string } | undefined;
  runtimeNames: Record<string, string>;
  activeRuntime(): string;
  runtimeInfo(): { features: { regenerate?: boolean; commands?: boolean } } | undefined;
  segmentStart(): number;
  runtimeLogo(runtime?: string): SVGSVGElement;
  modelFamilyLogo(model: string | undefined, name: string, fallback: string): string;
  syncControls(): void;
  syncDraft(): void;

  outcomes: Map<string | undefined, RunOutcome>;
  autoDrafts: Map<string | undefined, string>;
  guidanceCards: GuidanceCards;
  runFor(sessionId?: string): ConversationView | undefined;
  renderHelperStrip(helpers: readonly HelperAgent[]): void;
  stopHelper(id?: string): Promise<void>;
  restoredStatus(view: ConversationView): void;
  resultLimit(result: ChatEvent, runtime: string): object | null;
  runCommand(text: string): void;
  renderRunNote(): void;
  renderBranchOrigin(): void;
  revertMessage(sessionId: string | undefined, eventIndex: number): void;
  editMessage(sessionId: string | undefined, eventIndex: number, content?: string): void;
  runChat(prompt: string, continueSession?: boolean, regenerateAt?: number): Promise<void>;
  runFollowUp(view: ConversationView, card?: GuidanceCard): unknown;

  composerKey(): string;
  contextFiles(context: readonly unknown[]): SourceReference[];
  snapshotPrompt(): Required<PromptDraft>;
  discardUnusedPastes(): void;
  restorePrompt(draft: PromptDraft, focus?: boolean): void;
  focusComposer(options?: FocusOptions): void;
  attachmentItem(file: SourceReference, context: { session?: string }): HTMLElement;
  activePermissionPreset(): string;
  openCodeComposer(options?: { start?: number; end?: number; initialCode?: string; lang?: string }): void;
  safeFenceFor(code: string): string;
  insertCodeBlock(): void;
  clearRecall(): void;
  stashPrompt(draft: PromptDraft): void;

  // Owned by app.js, read or replaced after mounting.
  readonly transcriptDetail: string;
  currentView: ConversationView;
  turns: ConversationTurns;
  guidance: GuidanceQueue;
  readonly followUps: { commitFollowUp(id: string): void };
  helpersOf(view: ConversationView): readonly HelperAgent[];
  readonly clockOffset: number;
  viewInstalledPlugin(id: string): void;
  readonly failedSends: ReadonlyMap<string, { key: string; node: HTMLElement }>;
  readonly codeComposer: { open: boolean };
  readonly threads: { manage(id: string | undefined, action: string, eventIndex?: number): void };
  readonly workbench: {
    activity: {
      openAgent(id?: string): boolean;
      sync(sessionId: string | undefined, activity: ConversationActivity): void;
    };
    docs: {
      navigate(artifactId?: string, draftId?: string): unknown;
      saveMenu(sessionId: string, messageId: string): HTMLElement;
    };
    artifact(row: HTMLElement, changes: unknown): void;
    exitBrowserFullscreen(): void;
  };
}

export function mountChatRenderer(deps: ChatRendererDeps) {
  const {
    $, el, button, icon, state, request, notice, mountTurnRail, conversationTurns, retainedTurns,
    toolOutcome, screenshotInfo, activityDisclosures, activityIcons, addActivityTime, ansiOutput,
    appendActivity, appendReasoning, backgroundDelivery, conversationActivity, elapsedTime,
    formatDuration, helperDetail, openActivity, placeDocument, presentTense, refreshActivity,
    responseDiff, sourceLink, startActivity, testSummary, toolLifecycle, responseVariants, guidanceQueue,
    marked, hljs, displayText, formatModelName, latestModel, createChatMarkdown, codeOnly,
    prependPluginIcon, pretty, chatFind, show, activeProject, runtimeNames, activeRuntime, runtimeInfo,
    segmentStart, runtimeLogo, modelFamilyLogo, describeDisabled, syncControls, syncDraft, outcomes,
    autoDrafts, guidanceCards, runFor, renderHelperStrip, stopHelper, restoredStatus, resultLimit,
    runCommand, renderRunNote, renderBranchOrigin, revertMessage, editMessage, modal, field, composerKey,
    contextFiles, snapshotPrompt, discardUnusedPastes, restorePrompt, focusComposer, attachmentItem,
    displayResponseIdentity, modelOptions, choices, renderModel, activePermissionPreset, runChat,
    runFollowUp, openCodeComposer, safeFenceFor, insertCodeBlock, clearRecall, stashPrompt,
  } = deps;

  function copyButton(text: string | (() => string), label = "Copy") {
    const copy: HTMLButtonElement = button(label, async () => {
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

  const {
    rawCardIndexes, restoreRawCards, renderChatContent, markdown, codeLines, codeLabel, codeWindow, standaloneCode,
  } = createChatMarkdown({
    $, el, button, icon, copyIcon, state, hljs, notice, modal, activeProject, activePermissionPreset,
    composerKey, safeFenceFor, syncDraft, focusComposer, openCodeComposer, insertCodeBlock,
    get workbench() { return deps.workbench; },
    get codeComposer() { return deps.codeComposer; },
  });

  function activity(label: string, value: unknown, error = false) {
    const item = el("details", undefined, "activity");
    if (error) item.dataset.error = "";
    item.append(el("summary", label), el("pre", pretty(value) ?? ""));
    return item;
  }

  // Only use a known grammar. Preserve the literal command for selection and copying.
  function toolText(tag: "pre" | "code", text?: string, language?: string, cls?: string) {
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
  function toolResult(text?: string) {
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

  function activityStatus(display: Pick<ToolDisplay, "status" | "subagent">): ToolDisplayStatus {
    const status = display.subagent?.status;
    return status === "failed" || status === "stopped" ? status : display.status;
  }

  const workerStates: { running: WorkerState; [phase: string]: WorkerState | undefined } = {
    queued: ["Queued", "details"], running: ["Running", "regenerate"],
    waiting_approval: ["Waiting for approval", "shield"], stopping: ["Stopping", "hand"],
    completed: ["Completed", "check"], failed: ["Failed", "warning"], stopped: ["Stopped", "stop"],
  };

  function helperWorker(row: HTMLDetailsElement, elapsed: HTMLElement, output: HTMLElement) {
    row.className = "helper-worker";
    const heading = row.firstElementChild!;
    const title = el("strong");
    const target = el("span", "", "worker-target");
    const background = el("small", "Background", "worker-background");
    const state = el("span", "", "worker-state");
    state.setAttribute("aria-live", "polite");
    const preview = el("span", "", "worker-preview");
    const open = button("Open", () => {
      if (!deps.workbench.activity.openAgent(row.dataset.helperId)) row.open = true;
    }, "quiet-button helper-open-chat");
    const stop = button("Stop", () => void stopHelper(row.dataset.helperId), "quiet-button worker-stop");
    const identity = el("span", "", "worker-identity");
    identity.append(title, background, target);
    heading.replaceChildren(icon("reason"), identity, state, elapsed, open, stop, preview);
    return (agent: HelperAgent) => {
      row.dataset.helperId = agent.id;
      const live = agent.status === "running";
      const phase = live ? agent.state ?? "running" : agent.status;
      const [label, symbol] = workerStates[phase] ?? workerStates.running;
      if (state.textContent !== label) state.replaceChildren(icon(symbol), label);
      row.dataset.state = phase;
      row.dataset.lifecycle = toolLifecycle(phase);
      const logo = modelFamilyLogo(agent.model, agent.name, agent.runtime || "penguin");
      if ((heading.firstElementChild as SVGElement).dataset.runtimeId !== logo) heading.firstElementChild!.replaceWith(runtimeLogo(logo));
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
        : latest?.kind === "tool" && agent.activity === latest.name ? latest.display!.summary : undefined;
      preview.textContent = (live ? progress || (agent.activity !== "starting" && agent.activity) || agent.task || label
        : agent.error || agent.summary || agent.task || label).replace(/\s+/g, " ").trim();
      const start = typeof agent.startedAt === "number" ? agent.startedAt : Date.parse(agent.startedAt!);
      if (live) elapsed.dataset.startedAt = String(Number.isFinite(start) ? start - deps.clockOffset : elapsed.dataset.startedAt ?? Date.now());
      const duration = agent.durationMs ?? elapsedTime(elapsed) ?? (Date.parse(agent.finishedAt!) - start);
      elapsed.textContent = formatDuration(Math.max(0, duration)) || elapsed.textContent;
      if (!live) delete elapsed.dataset.startedAt;
      if (!live || !output.childElementCount) output.replaceChildren(helperDetail(el, agent, formatDuration));
      refreshActivity(row, el, icon);
    };
  }

  function toolActivity(call: ToolCall = {}, activity = deps.currentView.activity): ToolRow {
    const row = el("details", undefined, "tool-status");
    if (call.id) row.dataset.callId = call.id;
    const name = call.name ?? call.display?.title ?? "Tool";
    const bash = name === "bash";
    const documentTool = name === "artifactWrite" || name === "proposeMemory";
    const screenshot = name === "browserScreenshot" || call.display?.title === "browserScreenshot";
    const status = el("span", "Queued", "tool-state");
    const elapsed = el("small", undefined, "tool-elapsed");
    const tests = el("span", undefined, "test-summary");
    row.open = deps.transcriptDetail === "Verbose";
    row.dataset.lifecycle = "pending";
    const output = el("div", undefined, "tool-output");
    const label = el("span", screenshot ? "Browser screenshot" : bash ? "Bash" : name, "tool-label");
    const badge = el("small", undefined, "tool-server");
    // Draft results carry no title, so a saved call supplies it.
    let documentTitle = documentTool && typeof call.args?.title === "string" ? call.args.title : undefined;
    let summary: string | undefined;
    let args = call.args;
    const fallback = bash ? "command" : /^browser/.test(name) ? "browser" : /mcp/i.test(name) ? "mcp"
      : /grep|glob/.test(name) ? "search" : /read|list/i.test(name) ? "read" : /file|edit|patch|artifact/i.test(name) ? "edit"
        : name === "task" || name === "delegate_task" ? "agent" : "other";
    row.dataset.state = "queued";
    row.dataset.category = row.dataset.repeat = fallback;
    row.append(el("summary"), output);
    row.firstElementChild!.append(icon(activityIcons[fallback]), label, badge, tests, status, elapsed, icon("right"));

    // The assistant proposes calls before tool_start. Wait for the safe display
    // before showing arguments. Legacy events without one still have a fallback.
    function describe(input = args) {
      args = input;
      if (documentTool) {
        documentTitle ??= input?.title as string | undefined;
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
    function showStreams(streams: ToolStreams) {
      const texts: string[] = [];
      for (const key of ["stdout", "stderr", "output"] as const) {
        const stream = streams[key];
        const text = typeof stream === "string" ? stream : stream?.text;
        if (!text) continue;
        texts.push(text);
        const result = toolResult(text);
        (result.querySelector<HTMLElement>(".tool-result") ?? result).dataset.stream = key;
        output.append(el("h3", key), result);
        if ((stream as ToolDisplayOutput).truncated) output.append(el("small", "Output shortened · " + (stream as ToolDisplayOutput).bytes + " bytes reported"));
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
    let worker: ((agent: HelperAgent) => void) | undefined, helper: HelperAgent | undefined;
    function showHelper(agent: HelperAgent) {
      helper = agent;
      worker ??= helperWorker(row, elapsed, output);
      worker(agent);
    }
    function set(text: string, content?: unknown, failed = false, detail?: string | false, durationMs?: number) {
      if (worker) {
        if (helper!.status === "running" && ["Stopped", "Interrupted"].includes(text)) {
          showHelper({ ...helper!, status: "stopped", error: text });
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
      const active = ["pending", "running"].includes(lifecycle!);
      if (summary && (active || ["pending", "running"].includes(before!))) {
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
    function update(display: ToolDisplay, content?: unknown) {
      args = undefined;
      const agent = display.subagent;
      if (agent) {
        const id = (agent.id || helper?.id || call.id)!;
        const saved = activity.agents.get(id);
        showHelper({ id, durationMs: display.durationMs, error: display.error, ...agent, status: activityStatus(display), ...saved });
        for (const source of display.sources ?? []) output.append(sourceLink(el, source));
        return;
      }
      if (worker) return;
      row.dataset.category = display.category ?? fallback;
      row.dataset.repeat = display.mcp ? "mcp" : row.dataset.category;
      row.firstElementChild!.firstElementChild!.replaceWith(icon(activityIcons[row.dataset.category] ?? "plugin"));
      summary = display.summary;
      if (display.command && !display.summary) label.replaceChildren(toolText("code", display.command, "bash"));
      else label.textContent = display.summary || display.title;
      label.title = label.textContent;
      badge.textContent = display.mcp?.server ?? "";
      badge.title = display.mcp ? display.mcp.server + " / " + display.mcp.tool : "";
      output.replaceChildren();
      function field(title: string, text: string, shortened?: boolean) {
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
    function showCapture(content: unknown, outcome?: string) {
      const note = screenshotInfo(content, outcome);
      if (note) label.replaceChildren("Browser screenshot", el("small", note));
    }
    function documentResult(content: unknown) {
      if (!documentTool && name !== "git_pull_request") return;
      let result = content as string | DocumentResult | null | undefined;
      if (typeof result === "string") {
        try { result = JSON.parse(result) as DocumentResult | null; } catch { return; }
      }
      if (name === "git_pull_request") {
        const url = result?.compareUrl ?? result?.url;
        if (/^https:\/\//i.test(url!) && !output.querySelector(".activity-source")) {
          output.append(sourceLink(el, { title: "Open pull request in browser", url: url! }));
        }
        return;
      }
      if (!result?.artifactId && !result?.draftId) return;
      documentTitle = result.title || documentTitle;
      const change = result.draftId ? undefined : ["updated", "unchanged"].includes(result.action!) ? result.action : "created";
      const title = result.draftId ? "Suggested a memory note: " : { updated: "Updated artifact ", unchanged: "Kept artifact ", created: "Created artifact " }[change!];
      const documentName = (documentTitle || result.draftId || result.artifactId)!;
      label.textContent = label.title || title + documentName;
      const card = el("div", undefined, "document-card");
      const text = el("div");
      text.append(el("strong", documentName), el("small", result.draftId ? "Suggested memory note" : "Artifact " + change));
      const go = button(result.draftId ? "Review" : "Open", () => deps.workbench.docs.navigate(result.artifactId, result.draftId));
      go.ariaLabel = go.textContent + " " + documentName;
      card.append(icon(result.draftId ? "memory" : "artifacts"), text, go);
      placeDocument(row, (result.draftId || result.artifactId)!, card);
    }
    return { row, describe, bash, set, update, showHelper, showStreams, documentResult, showCapture: screenshot && showCapture };
  }

  function finishTool(tool: ToolRow, content: unknown, changes?: unknown, display?: ToolDisplay) {
    if (display) tool.update(display, content);
    else {
      tool.describe();
      const { label, detail, output } = toolOutcome(content, tool.bash);
      const streams = tool.bash && output !== undefined;
      tool.set(label, streams ? undefined : content, label === "Failed", tool.showCapture ? undefined : detail);
      if (streams) tool.showStreams((typeof content === "string" ? JSON.parse(content) : content) as ToolStreams);
      if (tool.showCapture) tool.showCapture(content, detail);
    }
    tool.documentResult(content);
    tool.finished = true;
    if (tool.row.dataset.state === "completed" && !tool.row.querySelector(".wb-artifact")) deps.workbench.artifact(tool.row, changes);
  }

  function assistantHeading(model?: string, runtime = activeRuntime()) {
    const heading = el("header");
    heading.append(runtimeLogo(runtime), el("span", runtime === "penguin" ? "Code Penguin" : runtimeNames[runtime], "author"));
    if (model) heading.append(el("small", model, "response-model"));
    return heading;
  }

  function modelIdentity(item?: Pick<TimelineItem, "responseModel">, fallback?: string | ResponseModel | null) {
    const raw = item?.responseModel ?? fallback;
    if (!raw) return "";
    return typeof raw === "string" ? raw : displayResponseIdentity(raw);
  }

  // A command or a started tool is evidence of use. Mentions, availability and
  // assistant proposals alone are not. Rebuild the same index on timeline replay.
  function pluginOwner({ command, name, args, display }: PluginEvent): string | undefined {
    const plugins = (state.boot?.plugins ?? []).filter(plugin => plugin.kind === "penguin");
    const namespace = (value?: string) => /^([a-z0-9][a-z0-9-]*):[^:]+$/.exec(value!)?.[1];
    if (command) {
      const id = namespace(command.name) ?? namespace(command.skillId);
      if (id) return id;
      return plugins.find(plugin => plugin.commands?.some(alias =>
        alias.name === command.name && alias.skillId === command.skillId))?.id;
    }
    const skill = name === "loadSkill" && args?.id as string | undefined;
    const agent = ["task", "delegate_task"].includes(name!) && args?.agent as string | undefined;
    const server = display?.mcp?.server ?? /^mcp__(.+?)__/.exec(name!)?.[1];
    if (!skill && !agent && !server) return;
    const matches = plugins.filter(plugin =>
      (skill && plugin.skills?.some(item => item.id === skill)) ||
      (agent && plugin.agents?.some(item => item.name === agent)) ||
      (server && plugin.mcpServers?.some(item => item.name === server)));
    if (matches.length === 1) return matches[0].id;
    if (!matches.length) return namespace((skill || agent) as string | undefined);
  }

  function pluginCapability({ command, name, args, display }: PluginEvent) {
    if (command) return "command /" + command.name;
    if (name === "loadSkill") return "skill " + args!.id;
    if (args?.agent) return "agent " + args.agent;
    return display?.mcp ? "tool " + display.mcp.server + " / " + display.mcp.tool : "tool " + name;
  }

  // Finished vendor runs reuse their live rows, which carry no arguments.
  const pluginUses = new WeakMap<Element, PluginEvent>();

  // One marker per plugin and turn, at the first use. Further uses raise its count.
  function includePlugin(turn: Turn, event: PluginEvent, anchor: Element, id = pluginOwner(event)) {
    if (!id) return;
    turn.plugins ??= new Map();
    let use = turn.plugins.get(id);
    if (!use) {
      const plugin = state.boot!.plugins.find(item => item.kind === "penguin" && item.id === id);
      const label = plugin?.displayName || plugin?.name || id;
      const chip = button("", () => {
        show("plugins");
        if (plugin) deps.viewInstalledPlugin(id);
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

  function placeInclusion(turn: Turn, chip: HTMLElement, anchor: Element) {
    let row = turn.pluginList ?? anchor.nextElementSibling;
    if (!row?.classList.contains("plugin-inclusions")) {
      row = el("div", undefined, "plugin-inclusions");
      anchor.after(row);
    }
    row.append(chip);
    const chips = [...turn.plugins!.values()].filter(use => !use.inMessage).map(use => use.chip);
    if (!turn.pluginList && chips.length >= 4) {
      // Four or more would outgrow the answer. Share one line at the first use.
      const list = turn.pluginList = el("details", undefined, "plugin-inclusions");
      list.open = deps.transcriptDetail === "Verbose";
      const summary = el("summary");
      summary.append(icon("plugin"), el("span"), icon("right"));
      list.append(summary);
      const rows = new Set(chips.map(item => item.parentElement!));
      rows.values().next().value!.before(list);
      list.append(...chips);
      for (const old of rows) old.remove();
    }
    if (turn.pluginList) turn.pluginList.querySelector("summary span")!.textContent = chips.length + " plugins loaded";
  }

  // Attached skills travel as text behind the message. See the send path in runChat.
  function splitAttachedSkills(content?: string) {
    const [text, ...parts] = (content ?? "").split(/\n\n\[Skill: ([a-z0-9][a-z0-9:-]*)\]\n/);
    return { text, skills: parts.flatMap((id, index) => index % 2 ? [] : [{ id, instructions: parts[index + 1] }]) };
  }

  function appendUser(turns: ConversationTurns, item: TimelineItem, session: ChatSession | null | undefined, activity: ConversationActivity,
    previous?: MessageBodies) {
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

  function commandChip(command: { name: string }) {
    const chip = el("span", undefined, "command-chip");
    const name = typeof command.name === "string" ? command.name : "";
    if (name) chip.append(el("code", `/${name}`));
    const known = state.commands.find(({ name: candidate }) => candidate === name);
    if (known?.label) chip.append(el("span", known.label, "chip-label"));
    return chip;
  }

  function reasoningBlock(text: string, { interrupted = false, streaming = false }: { interrupted?: boolean; streaming?: boolean } = {}) {
    const details = el("details", undefined, "reasoning");
    details.open = deps.transcriptDetail !== "Normal";
    details.dataset.state = interrupted ? "interrupted" : streaming ? "streaming" : "completed";
    const summary = el("summary");
    summary.append(icon("reason"), el("span", interrupted ? "Reasoning (interrupted)" : "Reasoning"), icon("right"));
    const body = markdown(text);
    body.classList.add("reasoning-body");
    if (interrupted) body.classList.add("reasoning-partial");
    details.append(summary, body);
    return details;
  }

  function copyIcon(source: () => string, label: string) {
    const control: HTMLButtonElement = button(undefined, async () => {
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

  function actionButton(action: MessageAction, sessionId: string | undefined, item: TimelineItem): HTMLElement {
    if (action === "copy") return copyIcon(() => item.content!, "Copy message");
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
        const quote = item.content!.replace(/^/gm, "> ") + "\n\n";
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
      control.onclick = () => deps.threads.manage(sessionId, "fork", item.eventIndex);
    }
    return control;
  }

  const responseNode = (eventIndex?: number | string) => $("messages").querySelector<HTMLElement>(`[data-event-index="${eventIndex}"]`);
  const followingChat = (scroll: HTMLElement) => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 32;

  const turnRail = mountTurnRail({ el, chat: $("chat"), scroll: $("scroll"), inner: $("scroll").querySelector<HTMLElement>(".chat-inner")! });
  function setEmpty(empty: boolean) {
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
  chatSize.observe($("scroll").querySelector(".chat-inner")!);
  $("jump-latest").onclick = () => {
    $("scroll").scrollTop = $("scroll").scrollHeight;
    syncJump();
    focusComposer({ preventScroll: true });
  };

  let variantUndo: VariantUndo | null | undefined;
  function compareVariants(sessionId: string | undefined, item: VariantItem) {
    if (state.busy || state.operation || sessionId !== state.session?.id) return;
    const { eventIndex, variants: { selected, count } } = item;
    const events = state.session!.events;
    const alternatives = responseVariants(events).get(eventIndex)?.alternatives;
    if (!alternatives || alternatives.size + 1 !== count) return notice("Reopen the chat to refresh the response list.", "warning");
    const texts = [events[eventIndex].content ?? "", ...[...alternatives.values()].map(group => group.at(-1)!.event.content ?? "")];
    const choices = texts.map((_, i): Choice => [String(i + 1), "A" + (i + 1) + (i + 1 === selected ? " · current" : "")]);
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
      const a = Number(from.querySelector("select")!.value);
      const b = Number(to.querySelector("select")!.value);
      const lines = responseDiff(texts[a - 1], texts[b - 1]);
      const added = lines.filter(([sign]) => sign === "+").length;
      const removed = lines.filter(([sign]) => sign === "-").length;
      summary.textContent = lines.length ? `A${a} → A${b} · ${added} lines added · ${removed} removed` : "Identical response text";
      diff.replaceChildren();
      // Batch consecutive lines so a large pasted response stays cheap to display.
      for (let i = 0; i < lines.length;) {
        const sign = lines[i][0];
        const group: string[] = [];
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

  function responseNavigation(sessionId: string | undefined, item: VariantItem) {
    const { selected, count } = item.variants;
    const nav = el("div", undefined, "response-variants");
    nav.setAttribute("role", "group");
    nav.setAttribute("aria-label", "Response variants");
    const arrow = (step: number, glyph: string, label: string) => {
      const target = selected + step;
      const control = button("", () => showVariant(sessionId, item.eventIndex, target, step), "msg-action");
      control.setAttribute("aria-label", label);
      control.title = label;
      control.append(icon(glyph));
      (control.dataset as WritableDataset).variantStep = step;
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
    if (variantUndo?.sessionId === sessionId && variantUndo!.eventIndex === item.eventIndex && variantUndo!.variant === selected) {
      const original = variantUndo!.original;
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

  async function showVariant(sessionId: string | undefined, eventIndex: number, variant: number, step: number, original?: number) {
    if (state.busy || state.session?.id !== sessionId) return;
    state.busy = true;
    state.tracking++;
    syncControls();
    try {
      const session = await request<ChatSession>(`/api/sessions/${sessionId}/variants`, "PATCH", { eventIndex, variant });
      variantUndo = original ? { sessionId, eventIndex, variant, original } : null;
      state.session = session;
      renderMessages(eventIndex);
      const selected = responseNode(eventIndex)?.querySelector(".response-variants span");
      if (selected && state.view === "chat") $("action-announcement").textContent = selected.ariaLabel;
      renderModel();
      renderBranchOrigin();
      if (original) $("dialog").addEventListener("close", () => responseNode(eventIndex)?.querySelector<HTMLElement>("[data-variant-undo]")?.focus({ preventScroll: true }), { once: true });
    } catch (error) {
      if (original) throw error;
      notice((error as Error).message);
    } finally {
      state.busy = false;
      syncControls();
      const node = responseNode(eventIndex);
      const control = node?.querySelector<HTMLElement>(`[data-variant-step="${step}"]:enabled`) ??
        node?.querySelector<HTMLElement>("[data-variant-step]:enabled") ?? node;
      control?.focus({ preventScroll: true });
    }
  }

  function reasoningState(details?: HTMLDetailsElement | null): ReasoningState | null | undefined {
    return details && {
      open: details.open, visible: details.open && details.closest<HTMLDetailsElement>(".tool-group")?.open, top: details.lastElementChild!.scrollTop,
      focused: details.firstElementChild === document.activeElement,
    };
  }

  function restoreReasoning(details?: HTMLDetailsElement | null, state?: ReasoningState | null) {
    if (details && state) {
      details.open = state.open;
      const group = details.closest<HTMLDetailsElement>(".tool-group");
      if (state.visible && group) group.open = true;
      details.lastElementChild!.scrollTop = state.top;
      if (state.focused) (details.firstElementChild as HTMLElement).focus({ preventScroll: true });
    }
  }

  // Reasoning joins the activity above its response, so steps that only think and
  // call tools share one disclosure. Returns that activity, if the response has reasoning.
  function placeResponse(block: HTMLElement, node: HTMLElement | null, pending?: PendingResponse) {
    const details = node?.querySelector<HTMLDetailsElement>(":scope > .reasoning");
    let group: HTMLDetailsElement | null | undefined;
    if (details) {
      if (node!.dataset.reasoningKey) details.dataset.responseKey = node!.dataset.reasoningKey;
      if (pending?.details?.isConnected) {
        pending.details.replaceWith(details);
        group = details.closest<HTMLDetailsElement>(".tool-group");
      } else appendReasoning(group = openActivity(block, el, icon, pending?.node), details);
    } else pending?.details?.remove();
    const visible = node?.childElementCount;
    if (pending) {
      if (visible) pending.node.replaceWith(node!);
      else pending.node.remove();
    } else if (visible) block.append(node!);
    return group;
  }

  function turnNotice(state: string, message: string) {
    const node = el("p", undefined, "turn-notice");
    node.dataset.state = state;
    node.append(icon("warning"), message);
    return node;
  }

  function recoveryNotice(status: string, message: string, error?: string) {
    const node = turnNotice(status, message);
    const sessionId = state.session?.id;
    function action(label: string, callback: () => void) {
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
    if (activeRuntime() === "penguin") action("Fork", () => deps.threads.manage(sessionId, "fork"));
    if (status !== "cancelled") node.append(copyButton(error || message, "Copy error"));
    return node;
  }

  function storageNotice(item: Pick<TimelineItem, "content" | "reasoning">) {
    const limited = [item.content, item.reasoning].some((value) =>
      /\[(?:(?:response|reasoning|tool output) truncated to fit the session event limit|reasoning omitted: session size limit)\]$/.test(value!));
    return limited ? turnNotice("truncated", "The saved copy is incomplete because it reached the session size limit.") : null;
  }

  // Vendor transcripts store one text summary per run. Keep the richer rows
  // already on screen when that same saved event is rendered after a run.
  function activityKey(item: Pick<TimelineItem, "id" | "timestamp">) {
    return JSON.stringify([item.id, item.timestamp]);
  }

  function runtimeActivity(item: TimelineItem, activity?: ConversationActivity) {
    const tool = toolActivity({ id: item.id, name: runtimeNames[item.runtime ?? activeRuntime()] + " activity" }, activity);
    if (!item.display) tool.row.dataset.recorded = "";
    if (item.display) tool.update(item.display, item.content);
    else tool.set(item.runtimeInterrupted ? "Interrupted" : "Recorded", item.content);
    const warning = storageNotice(item);
    if (warning) tool.row.firstElementChild!.append(warning);
    return tool.row;
  }

  function appendSavedActivities(item: SavedActivitiesItem, block: HTMLElement, turn: Turn, activity?: ConversationActivity) {
    // Saved runtime output has no per-output IDs or unambiguous delimiters.
    // Share one log across the rows, without guessing which lines belong to whom.
    const log = el("details", undefined, "tool-log");
    const pre = ansiOutput(item.content ?? "", el);
    log.append(el("summary", "Saved run output"), codeWindow(pre.textContent, "log", false, pre));
    let group: HTMLDetailsElement | undefined;
    const helpers = new Set<string>();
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
        const output = tool.row.querySelector(".tool-output")!;
        if (item.activities.length === 1) output.append(log.lastElementChild!);
        else output.append(button("View saved run output", () => {
          log.open = true;
          (log.firstElementChild as HTMLElement).focus();
        }, "quiet-button"));
      }
      group = appendActivity(block, tool.row, el, icon);
      includePlugin(turn, { id, display }, group);
    }
    if (item.content && item.activities.length > 1) group!.append(log);
    const warning = storageNotice(item);
    if (warning) block.append(warning);
    return group;
  }

  // Cache only the rendered message body. Surrounding controls, permissions,
  // attachment links and activity groups are derived from the latest session.
  const messageBodies = new WeakMap<Element, MessageBody>();
  // `final` marks the answer that ends a run. Only that one gets a footer: text
  // followed by tool calls, and text of a run that still works, stays plain.
  function messageNode(item: TimelineItem, session = state.session, { completed = false, final = false, previous }: MessageNodeOptions = {}) {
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
      details.append(el("summary", "Conversation hand-off"), markdown(item.content!));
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
        const { text, skills } = isAssistant ? { text: item.content!, skills: [] } : splitAttachedSkills(item.content);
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
      (item0.dataset as WritableDataset).eventIndex = item.eventIndex;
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
      if ((item.variants?.count as number) > 1) actions.append(responseNavigation(sessionId, item as VariantItem));
      if (hasBody) {
        actions.append(actionButton("quote", sessionId, item));
        // Panel controls copy a fragment. The footer always copies the original response.
        if (isAssistant) actions.append(actionButton("copy", sessionId, item));
      }
      if (item.role === "user" && item.actions?.includes("edit")) actions.append(actionButton("revert", sessionId, item));
      if (!item.toolCalls?.length) {
        for (const action of ["regenerate", "fork"] as const) {
          if (!item.actions?.includes(action) || (action === "regenerate" && !runtimeInfo()!.features.regenerate)) continue;
          const control = actionButton(action, sessionId, item);
          if (completed) {
            actions.classList.add("run-actions");
            control.dataset.runAction = action;
          }
          actions.append(control);
        }
      }
      if (isAssistant && cards.length && item.id && sessionId && !item.runtimeInterrupted) {
        actions.append(deps.workbench.docs.saveMenu(sessionId, item.id));
      }
      if (actions.children.length && (!isAssistant || final)) item0.append(actions);
    }
    return item0;
  }

  function transcript(events: readonly ChatEvent[] = []) {
    return events.filter((event) => ["assistant", "user", "tool"].includes(event.role!));
  }

  function timelineFallback(events: readonly ChatEvent[] = []) {
    const items: TimelineItem[] = [];
    let hasUser = false;
    for (const [eventIndex, event] of events.entries()) {
      if (event.reverted || !["user", "assistant", "tool"].includes(event.role!)) continue;
      const actions: TimelineAction[] = [];
      if (event.content) actions.push("copy");
      if (event.role === "user") { actions.push("edit"); hasUser = true; }
      actions.push("fork");
      if (event.role === "assistant" && hasUser) actions.push("regenerate");
      items.push({ ...event, eventIndex, actions, toolCalls: event.toolCalls ?? event.tool_calls,
        toolCallId: event.toolCallId ?? event.tool_call_id } as TimelineItem);
    }
    return items;
  }

  function savedModels(events: readonly ChatEvent[] = []) {
    const models = new Map<number, string>();
    let last: number | undefined;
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

  function chatView(messages: HTMLElement, status: HTMLElement, timing: HTMLElement, approval: HTMLElement) {
    const view = { messages, status, timing, approval, activity: conversationActivity(), approvals: new Map(), steer: false } as ConversationView;
    view.turns = conversationTurns(messages, el, assistantHeading);
    view.guidance = guidanceQueue({ $, el, button, state, request, syncDraft, cards: guidanceCards,
      snapshotPrompt, restorePrompt, contextFiles, discardUnusedPastes,
      notice: (text, severity) => {
        if (!severity) runNotice(view, text);
        else if (view === deps.currentView) notice(text, severity);
      },
      announce: text => {
        if (view === deps.currentView && state.view === "chat") $("action-announcement").textContent = text;
      } });
    return view;
  }

  function queuedFor(session?: string) {
    return [...guidanceCards.values()].filter(card => card.afterRun && card.session === session && card.status === "queued")
      .sort((left, right) => (left.order ?? Infinity) - (right.order ?? Infinity));
  }

  let draggedCard: GuidanceCard | undefined;
  function reorderQueue(card: GuidanceCard, other: GuidanceCard, after: boolean) {
    const queue = queuedFor(card.session).filter(item => item !== card);
    queue.splice(queue.indexOf(other) + (after ? 1 : 0), 0, card);
    queue.forEach((item, index) => { item.order = index; });
    if (after) other.node.after(card.node);
    else other.node.before(card.node);
    refreshQueueRail();
  }

  function queueControls(card: GuidanceCard): QueueControls {
    const controls = el("span", undefined, "queue-controls");
    function move(delta: number, control: HTMLButtonElement, opposite: HTMLButtonElement) {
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
      event.dataTransfer!.effectAllowed = "move";
      event.dataTransfer!.setData("text/plain", card.text);
      event.dataTransfer!.setDragImage(card.node, 0, 0);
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
      if (state.picking || deps.codeComposer.open) return notice("Finish inserting code or context first.", "warning");
      const draft = snapshotPrompt();
      if (draft.text || draft.context.length) {
        stashPrompt(draft);
        notice("Draft stashed · Open History to restore it.", "info");
      }
      deps.followUps.commitFollowUp(card.id);
      restorePrompt(card.draft!);
    });
    const up = button("↑", () => move(-1, up, down));
    up.ariaLabel = "Move up";
    const down = button("↓", () => move(1, down, up));
    down.ariaLabel = "Move down";
    const send = button("Send now", () => runFollowUp(deps.currentView, card));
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
  let announcementTimer: ReturnType<typeof setTimeout> | undefined;
  let lastAnnouncement = -Infinity;
  function announceResponse(view: ConversationView, message: string, approval = false) {
    if (view !== deps.currentView || state.view !== "chat") return;
    clearTimeout(announcementTimer);
    const publish = () => {
      if (view !== deps.currentView || state.view !== "chat") return;
      if (approval && !view.pendingApprovals) return;
      $("response-announcement").textContent = message;
      lastAnnouncement = performance.now();
    };
    const delay = lastAnnouncement + 1000 - performance.now();
    if (delay > 0) announcementTimer = setTimeout(publish, delay);
    else publish();
  }

  function runNotice(view: ConversationView, text: string) {
    view.error = text;
    if (view === deps.currentView) notice(text);
  }

  function newConversationView() {
    const { messages, status, timing, approval } = deps.currentView;
    return chatView(messages.cloneNode(false) as HTMLElement, status.cloneNode(false) as HTMLElement, timing.cloneNode(false) as HTMLElement, approval.cloneNode(false) as HTMLElement);
  }

  function restoreTerminalState(view: ConversationView, session?: ChatSession | null) {
    const last = session?.events?.slice(segmentStart()).findLast(event => event.runtimeState);
    if (last?.stopReason === "paused") view.paused = { turns: last.turns, skippedToolCalls: 0 };
    view.loopGuard = last?.stopReason === "loop-guard";
    if (last?.stopReason === "max-turns" || last?.stopReason === "truncated") view.limit = resultLimit(last, activeRuntime());
  }

  function mountConversation(session?: ChatSession | null) {
    const live = runFor(session?.id);
    const old = deps.currentView;
    const focusedAction = old.messages.querySelector<HTMLElement>(".send-failure button:focus");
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
      if (view.approval.childElementCount > 0) deps.workbench?.exitBrowserFullscreen();
      $("alert").hidden = true;
      deps.currentView = view;
      ({ turns: deps.turns, guidance: deps.guidance } = view);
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
    renderHelperStrip(deps.helpersOf(view));
    turnRail.sync();
    if (focusedAction?.isConnected) focusedAction.focus({ preventScroll: true });
    syncJump();
  }

  function runtimeDivider(item: Pick<TimelineItem, "runtime" | "content">, label: string, settings: DividerSettings) {
    const model = settings.runtimeSelection ?? settings.runtimeConfiguration ?? settings.model;
    const divider = el("details", undefined, "runtime-divider");
    const summary = el("summary");
    summary.append(runtimeLogo(item.runtime), el("strong", "Handoff to " + label),
      el("small", [model?.model, model?.effort ?? settings.reasoning].filter(Boolean).join(" · ")), icon("down"));
    divider.append(summary, el("pre", item.content));
    return divider;
  }

  function renderMessages(anchorIndex?: number, activeReasoning?: ReasoningState | null, stopped = false) {
    const scroll = $("scroll");
    const scrollTop = scroll.scrollTop;
    const anchor = anchorIndex === undefined ? undefined : responseNode(anchorIndex);
    const position = anchor?.getBoundingClientRect().top;
    const open = new Map(Array.from($("messages").querySelectorAll<HTMLDetailsElement>("[data-response-key]"), (details): Keyed<ReasoningState | null | undefined> =>
      [details.dataset.responseKey, reasoningState(details)]));
    const rawMessages = new Map(Array.from($("messages").querySelectorAll<HTMLElement>("[data-reasoning-key]"),
      (node): Keyed<number[]> => [node.dataset.reasoningKey, rawCardIndexes(node)]));
    const timeline = state.session?.timeline ?? timelineFallback(state.session?.events);
    const models = savedModels(state.session?.events ?? []);
    deps.currentView.activity = conversationActivity(state.session?.activity);
    const reviews = new Map<Turn, TurnReview>();
    const restoreActivity = activityDisclosures($("messages"));
    const activities = new Map<string, HTMLDetailsElement[]>();
    for (const row of $("messages").querySelectorAll<HTMLDetailsElement>("[data-activity-key]")) {
      const key = row.dataset.activityKey!;
      if (!activities.has(key)) activities.set(key, []);
      activities.get(key)!.push(row);
    }
    const optimistic = deps.currentView.messages.querySelector(":scope > .optimistic");
    const previous = new Map<number, MessageBody>();
    for (const article of deps.currentView.messages.querySelectorAll<HTMLElement>("article[data-event-index]")) {
      const body = messageBodies.get(article);
      if (body) previous.set(Number(article.dataset.eventIndex), body);
    }
    const focusedAction = deps.currentView.messages.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const owner = focusedAction?.closest<HTMLElement>("[data-event-index]");
    const focusIndex = owner && [...owner.querySelectorAll("button, a, summary, [tabindex]")].indexOf(focusedAction!);
    const runtime = activeRuntime();
    const kept = retainedTurns(deps.currentView.sealed, deps.currentView.messages, timeline, models, runtime);
    deps.turns.reset(kept);
    for (const { turn, review } of kept) reviews.set(turn, review);
    deps.currentView.sealed = kept;
    const resume = kept.at(-1)?.end ?? 0;
    let cacheable = true;
    let first = resume;
    deps.guidance.reconcile(timeline);
    deps.guidance.show();
    const openTools = new Map<string | undefined, ToolRow>();
    let previousTimestamp: string | undefined;
    let previousIndex = 0;
    // The end of a run between two messages means idle time, not work.
    const spent = (item: TimelineItem) => state.session!.events?.slice(previousIndex + 1, item.eventIndex)
      .some(event => event.runtimeState && event.runtimeState !== "running") ? NaN
      : Date.parse(item.timestamp) - Date.parse(previousTimestamp!);
    const startsRun = (item: TimelineItem) => item.runtimeHandoff || (item.role === "user" && !item.guidance?.id && !item.background);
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
        const segment = state.session!.runtimeSegments.find(({ startEventIndex }) => startEventIndex === item.eventIndex)!;
        deps.turns.divider(runtimeDivider(item, segment.label, segment.settings));
        continue;
      }
      if (item.role === "user") {
        const delivery = appendUser(deps.turns, item, state.session, deps.currentView.activity, previous);
        reviews.set(deps.turns.resolve(), { start: Date.parse(item.timestamp), eventIndex: item.eventIndex, prompt: delivery ?? item.content, changes: [] });
        previousTimestamp = item.timestamp;
        previousIndex = item.eventIndex;
        continue;
      }
      const turn = deps.turns.resolve(item.turnId);
      const block = deps.turns.assistant(turn, item.runtime, modelIdentity(item, models.get(item.eventIndex)));
      const review: TurnReview = reviews.get(turn) ?? { changes: [], eventIndex: item.eventIndex };
      reviews.set(turn, review);
      review.section = turn.section;
      review.end = Date.parse(item.timestamp);
      if (item.changes) review.changes.push(item.changes);
      const step = spent(item);
      if (item.role === "tool") {
        const tracked = (group: HTMLDetailsElement) => { addActivityTime(group, step); return group; };
        if (item.activities?.length || (item.runtime ?? activeRuntime()) !== "penguin") {
          const rows = activities.get(activityKey(item));
          if (rows && !item.display) {
            for (const row of rows) {
              const group = appendActivity(block, row, el, icon);
              if (pluginUses.has(row)) includePlugin(turn, pluginUses.get(row)!, group);
            }
            tracked(openActivity(block, el, icon));
            const warning = storageNotice(item);
            if (warning) block.append(warning);
          } else if (item.activities?.length) {
            tracked(appendSavedActivities(item as SavedActivitiesItem, block, turn)!);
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
        includePlugin(turn, { ...tool.call, id: item.toolCallId, display: item.display }, tool.row.closest(".tool-group")!);
        const group = tool.row.closest<HTMLDetailsElement>(".tool-group");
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
          : !stopped && !deps.currentView.limit && (!deps.currentView.running || deps.currentView.completed);
        const terminal = boundary && state.session!.events?.slice(runStart, next?.eventIndex)
          .findLast(event => event.runtimeState)?.runtimeState;
        const completed = boundary && item.content?.trim() && !item.toolCalls?.length && !item.runtimeInterrupted &&
          (!terminal || terminal === "completed");
        if (!next || startsRun(next)) {
          if (cacheable && completed && !openTools.size && first === (kept.at(-1)?.end ?? 0) &&
              turn.section.parentElement === deps.currentView.messages) {
            const entries = timeline.slice(first, index + 1);
            kept.push({ turn, review, runtime, entries, end: index + 1, models: entries.map(entry => models.get(entry.eventIndex)) });
          } else cacheable = false;
        }
        const final = !item.toolCalls?.length &&
          (next ? startsRun(next) : !deps.currentView.running || deps.currentView.finished || deps.currentView.completed);
        const node = messageNode(item, state.session, { completed, final, previous });
        const group = placeResponse(block, node);
        // A response with text also spent its step writing. That share is unknown.
        if (group && !item.content?.trim()) addActivityTime(group, step);
        if (item.timestamp && previousTimestamp && !turn.header!.querySelector(".response-duration")) {
          const elapsed = Date.parse(item.timestamp) - Date.parse(previousTimestamp);
          if (Number.isFinite(elapsed) && elapsed >= 0) {
            const label = el("small", formatDuration(elapsed), "response-duration");
            label.title = "Time since the previous message in this chat";
            turn.header!.append(label);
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
    if (deps.currentView.running && !deps.currentView.finished && !deps.currentView.completed && !stopped) records.pop();
    deps.currentView.activity.turns = records.filter(record => record.section);
    deps.currentView.activity.restores = state.session?.events?.flatMap(event => event.checkpointRestore ?? []);
    deps.workbench.activity.sync(state.session?.id, deps.currentView.activity);
    restoreActivity();
    for (const failure of deps.failedSends.values()) {
      if (failure.key === composerKey()) $("messages").append(failure.node);
    }
    if (optimistic) deps.currentView.messages.append(optimistic);
    if (deps.currentView.preview?.textContent) deps.currentView.messages.append(deps.currentView.preview);
    const reattached = deps.currentView.restored && deps.currentView.running && !deps.currentView.finished;
    for (const tool of openTools.values()) {
      tool.set(reattached ? "Running" : stopped ? "Stopped" : "Interrupted");
      const elapsed = tool.row.querySelector<HTMLElement>(".tool-elapsed")!;
      if (reattached && Number.isFinite(tool.proposedAt)) (elapsed.dataset as WritableDataset).startedAt = tool.proposedAt! - deps.clockOffset;
    }
    const latestBlock = $("messages").querySelector<HTMLElement>(":scope > .chat-turn:last-of-type > .message.assistant");
    if (reattached && latestBlock?.lastElementChild!.matches(".tool-group, .plugin-inclusions, .document-cards")) {
      const group = openActivity(latestBlock, el, icon);
      const since = Date.parse(previousTimestamp!) - deps.clockOffset;
      startActivity(group, "", Number.isFinite(since) ? since - (elapsedTime(group) ?? 0) : undefined);
    }
    const terminal = state.session?.events?.slice(segmentStart()).findLast((event) => event.runtimeState)?.runtimeState;
    if ((!deps.currentView.running || deps.currentView.finished) && !deps.currentView.limit &&
        !deps.currentView.loopGuard && !deps.currentView.paused && (terminal === "running" || terminal === "failed")) {
      $("messages").append(recoveryNotice(terminal, terminal === "failed" ? "Turn failed. Check the last result before retrying."
        : "Connection interrupted. The runtime may have performed work before the disconnect.", deps.currentView.error));
    } else if (terminal === "cancelled") $("messages").append(recoveryNotice(terminal, "Turn cancelled."));
    if (terminal && !state.busy) $("run-status").textContent = deps.currentView.paused ? "Paused safely"
      : deps.currentView.loopGuard ? "Repeated tool errors" : deps.currentView.limit ? "Limit reached"
      : terminal === "running" ? "Interrupted" : formatModelName(terminal);
    setEmpty(!$("messages").childElementCount);
    turnRail.sync();
    for (const details of $("messages").querySelectorAll<HTMLDetailsElement>("[data-response-key]")) {
      restoreReasoning(details, open.get(details.dataset.responseKey));
    }
    for (const node of $("messages").querySelectorAll<HTMLElement>("[data-reasoning-key]")) {
      restoreRawCards(node, rawMessages.get(node.dataset.reasoningKey));
    }
    if (anchorIndex !== undefined) {
      const current = responseNode(anchorIndex);
      if (current) {
        restoreReasoning($("messages").querySelector<HTMLDetailsElement>(`[data-response-key="${CSS.escape(current.dataset.reasoningKey!)}"]`), activeReasoning);
      }
      if (current && position !== undefined) scroll.scrollTop += current.getBoundingClientRect().top - position;
      else scroll.scrollTop = scrollTop;
    }
    if (focusedAction && document.activeElement === document.body) {
      const replacement = owner && responseNode(owner.dataset.eventIndex);
      const candidate = replacement?.querySelectorAll<HTMLElement>("button, a, summary, [tabindex]")[focusIndex!];
      const same = candidate && candidate.tagName === focusedAction.tagName &&
        candidate.getAttribute("aria-label") === focusedAction.getAttribute("aria-label") &&
        candidate.dataset.messageAction === focusedAction.dataset.messageAction &&
        candidate.dataset.codeAction === focusedAction.dataset.codeAction;
      (focusedAction.isConnected ? focusedAction : same ? candidate : replacement)?.focus({ preventScroll: true });
    }
    syncJump();
  }

  return {
    copyButton, rawCardIndexes, restoreRawCards, renderChatContent, markdown, codeLines, codeLabel,
    activity, activityStatus, toolActivity, finishTool, modelIdentity, pluginUses, includePlugin,
    appendUser, reasoningBlock, responseNode, followingChat, turnRail, setEmpty, syncJump,
    reasoningState, restoreReasoning, placeResponse, recoveryNotice, storageNotice, activityKey,
    runtimeActivity, appendSavedActivities, messageNode, transcript, timelineFallback, chatView,
    queuedFor, refreshQueueRail, announceResponse, runNotice, newConversationView, restoreTerminalState,
    mountConversation, runtimeDivider, renderMessages,
  };
}
