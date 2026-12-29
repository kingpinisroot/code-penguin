import type { BackgroundMarker } from "../core/guidance.js";
import path from "node:path";
import { runtimeLink, appendRuntimeSegment, appendSessionEvent, createSession, newSessionId, redactEvent, redactSecretsInString, redactStreamingReasoning,
  StreamingRedactor, type ChatSettings, type Session, type SessionEvent } from "../sessions/index.js";
import { describeRunEnd, runEndFields, runStartFields, terminalRunEnd } from "../sessions/run-end.js";
import { plainErrorText } from "../llm/errors.js";
import type { MainOptions } from "../cli.js";
import { ATTACHMENT_COPIES_DIR, copyOutsideAttachments, removeAttachmentCopies } from "../sessions/attachment-copies.js";
import type { SourceReference } from "../sources.js";
import type { ToolApprovalRequest, ResponseMetadata } from "../core/loop.js";
import type { AgentRuntime, RuntimeInteraction, InteractionResponse, RuntimeConfiguration, RuntimeMcpHttpServer, RuntimeOrchestratorMcp,
  RuntimePolicy, RuntimeSelection, RuntimeTurn } from "../runtime/agent.js";
import type { RunOrchestrator } from "./orchestrator.js";
import { externalAgentPreferences } from "../runtime/prompt.js";
import type { AgentSettings } from "../runtime/settings.js";
import { chatMessage, segmentMessage, turnIdFor } from "./chat.js";
import { historyToolDisplay, runtimeActivityDisplay, storedActivities, storedToolDisplay, type RuntimeActivityDetails,
  type SubagentDisplay, type ToolDisplay, type ToolDisplayStatus } from "../core/tool-display.js";
import { SUBAGENT_TRANSCRIPT_LIMITS, validSubagentId, type SubagentTranscript, type SubagentTranscriptEntry,
  type SubagentTranscriptStore } from "../subagents/transcript.js";
import type { PermissionPreset } from "./permissions.js";

/** Helpers tracked per external runtime turn; later ones are forwarded live but not saved. */
const TRACKED_SUBAGENTS = 100;
const LIFECYCLE = new Set(["agent_started", "agent_status", "agent_delta", "agent_event", "agent_finished"]);
const FINISHED = new Set(["completed", "failed", "stopped"]);
/** Native loop notices that belong to the current conversation turn (self-healing recovery and safe pause). */
const TURN_NOTICES = new Set(["recovery", "run_paused"]);

/**
 * A helper an external runtime reported during this turn: an OpenCode child
 * session, a Claude Code Task/Agent call, or a cross-runtime delegate. Its
 * live events build a bounded transcript, saved when it finishes.
 */
interface TrackedSubagent {
  id: string;
  name: string;
  task: string;
  started: number;
  runtime?: string;
  runtimeLabel?: string;
  model?: string;
  provider?: string;
  delegated: boolean;
  /** A background delegate: it outlives this vendor turn and reports to the run. */
  background: boolean;
  entries: SubagentTranscriptEntry[];
  /** Helper tool call ID → index in `entries`. */
  calls: Map<string, number>;
  toolsUsed: Set<string>;
  truncated: boolean;
  /** Set when it finished: the display saved with the turn's activity rows. */
  display?: SubagentDisplay;
}

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function line(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : undefined;
}

function timeOf(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

export async function runRuntimeChat(options: {
  native?: MainOptions;
  skills?: Array<{ name: string; instructions: string }>;
  /** Saved Agent settings. Vendor runtimes receive only the structured behavior part. */
  agentSettings?: AgentSettings;
  messageAttachments: SourceReference[];
  interact(request: RuntimeInteraction): Promise<InteractionResponse>;
  runtime: AgentRuntime; policy: RuntimePolicy; signal: AbortSignal; workspace: string; penguinHome: string;
  /**
   * Whether the user trusts `workspace` right now (RuntimeTurn.trusted), asked as the last thing before an external CLI starts.
   * Throws while changed project settings wait for a review. Without it the project counts as untrusted.
   */
  trusted?(): Promise<boolean>;
  session?: Session; projectId: string; prompt: string; attachments: SourceReference[]; selection?: RuntimeSelection;
  permissionPreset?: PermissionPreset;
  mcpServers?: RuntimeMcpHttpServer[]; secrets?: string[];
  /**
   * Cross-runtime delegation for this run. Vendor runtimes receive the
   * in-process view and, where they reach tools over MCP, the loopback server.
   * Lifecycle events are sent as the matching agent_* events of this turn.
   */
  orchestrator?: RunOrchestrator; orchestratorMcp?: RuntimeOrchestratorMcp;
  /**
   * Where helper transcripts of external runtime turns are saved (OpenCode
   * child sessions, Claude Code Task/Agent). Delegates save their own.
   */
  subagentTranscripts?: Pick<SubagentTranscriptStore, "save">;
  responseId(turn: number): string; claimSession(id: string): Promise<void>;
  canEdit: RuntimeTurn["canEdit"];
  send(type: string, data: unknown): void; approve(request: ToolApprovalRequest): Promise<boolean>;
  /** Receives the runtime's steer handler, or undefined when it closes. */
  registerSteer?(steer: ((text: string) => Promise<boolean>) | undefined): void;
  /**
   * Switch `session` to this runtime in the same turn. The handoff text (from
   * buildHandoff) becomes the new segment's divider. Penguin: the segment is
   * opened before the turn. Vendors: a fresh thread gets the handoff and the
   * user's message as one prompt, and the segment is opened only once the
   * vendor opens that thread; a failure before then leaves the chat unchanged.
   */
  handoff?: { text: string; settings: ChatSettings };
  /** This turn delivers background task results: the prompt is from Code Penguin, not from the user. */
  background?: BackgroundMarker;
}) {
  let session = options.session;
  const previous = session && runtimeLink(session.events);
  const started = Date.now();
  let firstTokenMs: number | undefined;
  const extraSecrets = options.orchestratorMcp ? [options.orchestratorMcp.token, `Bearer ${options.orchestratorMcp.token}`] : [];
  let seenCount = -1;
  let secrets: string[] = [];
  function activeSecrets() {
    const count = options.secrets?.length ?? 0;
    if (count !== seenCount) {
      seenCount = count;
      secrets = [...options.secrets ?? [], ...extraSecrets].filter(Boolean).sort((a, b) => b.length - a.length);
    }
    return secrets;
  }
  function scrub(text: string, streaming = false) {
    const list = activeSecrets();
    const redacted = list.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
    let withheld = 0;
    if (streaming) {
      // The next delta can complete a credential that is currently split across chunks.
      for (const secret of list) {
        for (let length = Math.min(redacted.length, secret.length - 1); length > withheld; length--) {
          if (redacted.endsWith(secret.slice(0, length))) {
            withheld = length;
            break;
          }
        }
      }
    }
    return redacted.slice(0, redacted.length - withheld);
  }
  function scrubValue(value: unknown, streaming = false, patterns = false): unknown {
    const clean = (text: string, partial = streaming) => patterns ? redactSecretsInString(scrub(text, partial)) : scrub(text, partial);
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map((item) => scrubValue(item, streaming, patterns));
    if (value && typeof value === "object") {
      // Field names are always complete, so nothing at their end is held back.
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key, false), scrubValue(item, streaming, patterns)]));
    }
    return value;
  }
  // Events keep their order while a helper transcript is being saved: an
  // agent_finished waits for its save (so `hasTranscript` is accurate) and
  // everything sent after it queues behind it.
  let outbox: Promise<void> | undefined;
  let queued = 0;
  function enqueue(work: () => unknown) {
    queued += 1;
    outbox = (outbox ?? Promise.resolve()).then(work).catch(() => undefined).then(() => {
      queued -= 1;
      if (!queued) outbox = undefined;
    });
  }
  function send(type: string, data: unknown) {
    if (outbox) enqueue(() => options.send(type, data));
    else options.send(type, data);
  }
  async function drain() {
    while (outbox) await outbox;
  }
  let answer = "";
  let reasoning = "";
  let legacyTextLen = 0;
  // Streamed text is redacted incrementally over a window longer than any secret: O(n), never a raw tail.
  const streamOptions = {
    redact: (text: string) => redactStreamingReasoning(scrub(text, true)),
    lookback: () => Math.max(256, (activeSecrets()[0]?.length ?? 0) + 64),
  };
  const textStream = new StreamingRedactor(streamOptions);
  const reasoningStream = new StreamingRedactor(streamOptions);
  let metadata: ResponseMetadata | undefined;
  let configuration: RuntimeConfiguration | undefined;
  const local = options.runtime.session === "local";
  let sessionId: string | undefined;
  let assistantEventIndex: number | undefined;
  let assistantCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  let opened = false;
  let vendorTurnId: string | undefined;
  const handoff = options.handoff;
  const prior = session?.events.slice(previous?.startEventIndex).reverse().find((event) => event.runtimeState);
  // A handoff opens a new thread: the previous runtime's interrupted turn is not repeated there.
  const uncertain = !local && !handoff && (prior?.runtimeState === "failed" || prior?.runtimeState === "running");
  if (uncertain) {
    send("log", "The last turn may have run before disconnecting. Check its effects before repeating any actions.");
    const last = session?.events.slice().reverse().find(({ type }) => type === "user");
    // Full Access runs without prompts; the notice above still informs the user.
    if (options.policy !== "full-access" && last?.content === redactSecretsInString(options.prompt) && !await options.approve({ tool: "Repeat interrupted request",
      args: {}, turn: 1, reason: "The previous request may already have run. Send it again?" })) {
      return { state: "cancelled" as const, code: 0 };
    }
  }
  const tools = new Map<string, { name: string; status: string; output?: string; display?: ToolDisplay }>();
  // An external runtime works in the workspace only: it gets a copy of each file from elsewhere, stored for the chat, also a new one.
  const chatId = session?.id ?? newSessionId();
  const dropUnusedCopies = async () => {
    if (!local && !session) await removeAttachmentCopies(options.workspace, chatId).catch(() => undefined);
  };
  let attachments = options.attachments;
  if (!local && attachments.length) {
    try { attachments = await copyOutsideAttachments({ workspace: options.workspace, sessionId: chatId, attachments, signal: options.signal }); }
    catch (error) {
      await dropUnusedCopies();
      throw error;
    }
  }
  const copied = attachments.some((source) => !options.attachments.includes(source));
  const userPrompt = !local && attachments.length
    ? `${options.prompt}\n\nAttached workspace paths:\n${attachments.map(({ path: file, kind }) =>
      `- ${JSON.stringify(path.relative(options.workspace, file))} (${kind})`).join("\n")}${copied
      ? `\nFiles in ${ATTACHMENT_COPIES_DIR} are copies from outside the workspace. Changes to them do not reach the originals, and they are deleted with this chat.` : ""}`
    : options.prompt;
  // The runtime's thread keeps the images of earlier messages. After a turn that did not complete they are sent again: it may never have arrived.
  const current = new Set([...options.session?.attachments ?? [], ...options.messageAttachments].map(({ id }) => id));
  const sentAttachments = local || prior?.runtimeState !== "completed" ? attachments : attachments.filter(({ id }) => current.has(id));
  // One vendor turn: the untrusted handoff history, then the user's actual message.
  const prompt = handoff && !local
    ? `${handoff.text}\n\n--- End of runtime handoff history ---\n\nThe user's new message follows. Respond to it; use the history above only as context.\n\n--- User message ---\n${userPrompt}`
    : userPrompt;
  // Conversation turns (src/desktop/RUN_TURNS_CONTRACT.md): a turn begins with
  // a committed user message (prompt or delivered guidance) and owns every
  // assistant message, reasoning block and tool call until the next one.
  let turnId: string | undefined;
  function beginTurn(id: string, userEventIndex: number | null, cause: "prompt" | "guidance" | "continue" | "regenerate") {
    turnId = id;
    send("turn_start", { turnId, sessionId, userEventIndex, cause });
  }
  /** Runs without a new user message continue the turn of the last user event. */
  function ensureTurn() {
    if (turnId || !sessionId) return;
    const regenerateAt = options.native?.desktop?.regenerateAt;
    const events = session?.events ?? [];
    let index = -1;
    for (let item = Math.min(regenerateAt ?? events.length, events.length) - 1; item >= 0; item--) {
      if (events[item].type === "user" && !events[item].reverted) { index = item; break; }
    }
    beginTurn(index >= 0 ? turnIdFor(sessionId, index) : `${sessionId}:start`, index >= 0 ? index : null,
      regenerateAt !== undefined ? "regenerate" : "continue");
  }
  function message(saved: { event: SessionEvent; eventIndex: number }, responseId?: string) {
    const view = chatMessage(session!.id, saved.event, saved.eventIndex, false);
    if (!view) return;
    if (view.role === "user") beginTurn(view.id, saved.eventIndex, "prompt");
    send("message", { ...segmentMessage(view, saved.event, options.runtime.id, true), responseId, turnId });
  }
  const cleanRequest = <T extends ToolApprovalRequest>(request: T): T => ({
    ...request, tool: redactSecretsInString(scrub(request.tool)), reason: redactSecretsInString(scrub(request.reason)),
    args: scrubValue(redactEvent({ type: "meta", args: request.args, timestamp: "" }).args) as Record<string, unknown>,
  });
  /** Open the new segment and show its divider live, exactly as the saved timeline will. */
  async function openSegment(target: Session, threadId: string, settings: ChatSettings) {
    const [divider] = await appendRuntimeSegment(target, { runtime: options.runtime.id, label: options.runtime.label, threadId },
      handoff!.text, settings);
    if (divider) message(divider);
  }
  if (handoff && local && session) {
    // The session lease is already held; the native turn reads the new segment.
    await openSegment(session, session.id, handoff.settings);
  }
  function pushEntry(tracked: TrackedSubagent, entry: SubagentTranscriptEntry) {
    if (tracked.entries.length >= SUBAGENT_TRANSCRIPT_LIMITS.entries) {
      const drop = tracked.entries[0]?.kind === "task" ? 1 : 0;
      if (drop < tracked.entries.length) {
        tracked.entries.splice(drop, 1);
        tracked.truncated = true;
        for (const [callId, index] of tracked.calls) {
          if (index === drop) tracked.calls.delete(callId);
          else if (index > drop) tracked.calls.set(callId, index - 1);
        }
      }
    }
    tracked.entries.push(entry);
  }
  function recordTool(tracked: TrackedSubagent, event: unknown) {
    if (!plain(event)) return;
    if (event.type !== "tool_start" && event.type !== "tool_end" && event.type !== "tool_error") return;
    const call = plain(event.data) ? event.data : undefined;
    if (!call || !validSubagentId(call.id)) return;
    const name = line(call.name ?? call.tool, 160);
    const display = storedToolDisplay(call.display, SUBAGENT_TRANSCRIPT_LIMITS.output);
    if (!name || !display) return;
    if (tracked.toolsUsed.size < SUBAGENT_TRANSCRIPT_LIMITS.tools) tracked.toolsUsed.add(name);
    const entry: SubagentTranscriptEntry = { kind: "tool", toolCallId: call.id, name, display };
    const existing = tracked.calls.get(call.id);
    if (existing !== undefined && tracked.entries[existing]?.kind === "tool") tracked.entries[existing] = entry;
    else {
      pushEntry(tracked, entry);
      tracked.calls.set(call.id, tracked.entries.length - 1);
    }
  }
  const trackedSubagents = new Map<string, TrackedSubagent>();
  function handleLifecycle(type: string, rawData: unknown) {
    const data = plain(rawData) ? scrubValue(rawData) as Record<string, unknown> : undefined;
    if (!data || !validSubagentId(data.id)) {
      send(type, data ? { ...data, turnId } : rawData);
      return;
    }
    const id = data.id;
    if (type === "agent_started") {
      if (!trackedSubagents.has(id) && trackedSubagents.size < TRACKED_SUBAGENTS) {
        const name = line(data.name, 80) ?? "Subagent";
        const task = redactSecretsInString(typeof data.task === "string" ? data.task : "");
        const entries: SubagentTranscriptEntry[] = task
          ? [{ kind: "task", text: task.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.text),
              ...(task.length > SUBAGENT_TRANSCRIPT_LIMITS.text ? { truncated: true } : {}) }]
          : [];
        trackedSubagents.set(id, {
          id, name, task, started: timeOf(data.startedAt) ?? Date.now(),
          runtime: line(data.runtime, 40), runtimeLabel: line(data.runtimeLabel, 80),
          model: line(data.model, 200), provider: line(data.provider, 200),
          delegated: data.delegated === true, background: data.background === true,
          entries, calls: new Map(), toolsUsed: new Set(), truncated: false,
        });
      }
      send(type, { ...data, turnId });
      return;
    }
    if (type === "agent_delta") {
      const tracked = trackedSubagents.get(id);
      const text = typeof data.text === "string" ? redactSecretsInString(data.text) : "";
      if (tracked && !tracked.display && text) {
        const last = tracked.entries.at(-1);
        if (last?.kind === "assistant") {
          const combined = last.text + text;
          last.text = combined.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.text);
          if (combined.length > SUBAGENT_TRANSCRIPT_LIMITS.text) {
            last.truncated = true;
            tracked.truncated = true;
          }
        } else {
          const clipped = text.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.text);
          if (text.length > SUBAGENT_TRANSCRIPT_LIMITS.text) tracked.truncated = true;
          pushEntry(tracked, { kind: "assistant", text: clipped, ...(text.length > SUBAGENT_TRANSCRIPT_LIMITS.text ? { truncated: true } : {}) });
        }
      }
      send(type, { ...data, turnId });
      return;
    }
    if (type === "agent_event") {
      const tracked = trackedSubagents.get(id);
      if (tracked && !tracked.display) recordTool(tracked, data.event);
      send(type, { ...data, turnId });
      return;
    }
    if (type === "agent_finished") {
      const tracked = trackedSubagents.get(id);
      const name = line(data.name, 80) ?? tracked?.name ?? "Subagent";
      const status = (typeof data.status === "string" && FINISHED.has(data.status)
        ? data.status : "completed") as Exclude<ToolDisplayStatus, "running">;
      const delegated = data.delegated === true || tracked?.delegated === true;
      const task = typeof data.task === "string" ? redactSecretsInString(data.task) : tracked?.task ?? "";
      const summary = typeof data.summary === "string" ? redactSecretsInString(data.summary)
        : typeof data.output === "string" ? redactSecretsInString(data.output) : "";
      const error = typeof data.error === "string" ? redactSecretsInString(data.error) : "";
      const toolsUsed = [...new Set([
        ...(Array.isArray(data.toolsUsed) ? data.toolsUsed.filter((item): item is string => typeof item === "string") : []),
        ...(tracked?.toolsUsed ?? []),
      ])].slice(0, SUBAGENT_TRANSCRIPT_LIMITS.tools).map((item) => redactSecretsInString(item).slice(0, 80));
      const durationMs = typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0
        ? Math.round(data.durationMs) : tracked ? Math.max(0, Date.now() - tracked.started) : undefined;
      const turns = typeof data.turns === "number" && Number.isSafeInteger(data.turns) && data.turns >= 0 ? data.turns : undefined;
      const runtime = line(data.runtime, 40) ?? tracked?.runtime;
      const runtimeLabel = line(data.runtimeLabel, 80) ?? tracked?.runtimeLabel;
      const model = line(data.model, 200) ?? tracked?.model;
      const provider = line(data.provider, 200) ?? tracked?.provider;
      const subagentDisplay: SubagentDisplay = {
        id, name, status,
        ...(task ? { task: task.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.task),
          ...(task.length > SUBAGENT_TRANSCRIPT_LIMITS.task || data.taskTruncated === true ? { taskTruncated: true } : {}) } : {}),
        ...(summary ? { summary: summary.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.summary),
          ...(summary.length > SUBAGENT_TRANSCRIPT_LIMITS.summary || data.summaryTruncated === true ? { summaryTruncated: true } : {}) } : {}),
        ...(error ? { error: error.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.error) } : {}),
        ...(turns !== undefined ? { turns } : {}),
        ...(toolsUsed.length ? { toolsUsed } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(runtime ? { runtime } : {}), ...(runtimeLabel ? { runtimeLabel } : {}),
        ...(model ? { model } : {}), ...(provider ? { provider } : {}),
        ...(delegated ? { delegated: true } : {}),
        ...(data.background === true || tracked?.background ? { background: true } : {}),
      };
      // Replace any OpenCode `${id}:agent` progress row with the finished subagent display so reload stays deduped.
      tools.delete(`${id}:agent`);
      const rowName = delegated ? "delegate_task" : name;
      const outputText = summary || error || undefined;
      const display = runtimeActivityDisplay({ name: rowName, status, output: outputText,
        details: { kind: "subagent", agent: name, subagent: subagentDisplay } });
      tools.set(id, { name: rowName, status, output: outputText, display });
      if (tracked) tracked.display = subagentDisplay;
      const targetSessionId = session?.id ?? sessionId;
      if (!delegated && options.subagentTranscripts && targetSessionId && tracked) {
        const finishedAt = typeof data.finishedAt === "string" ? data.finishedAt : new Date().toISOString();
        const startedAt = typeof data.startedAt === "string" ? data.startedAt : new Date(tracked.started).toISOString();
        const record: SubagentTranscript = {
          id, name, status,
          task: task.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.task), taskTruncated: task.length > SUBAGENT_TRANSCRIPT_LIMITS.task,
          summary: summary ? summary.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.summary) : null,
          summaryTruncated: summary.length > SUBAGENT_TRANSCRIPT_LIMITS.summary,
          error: error ? error.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.error) : null,
          turns: turns ?? null, toolsUsed, durationMs: durationMs ?? null, startedAt, finishedAt,
          truncated: tracked.truncated, entries: tracked.entries,
          ...(runtime ? { runtime } : {}), ...(runtimeLabel ? { runtimeLabel } : {}),
          ...(model ? { model } : {}), ...(provider ? { provider } : {}),
        };
        const currentTurnId = turnId;
        enqueue(async () => {
          const saved = await options.subagentTranscripts!.save(targetSessionId, record).catch(() => false);
          options.send("agent_finished", { ...data, hasTranscript: saved || data.hasTranscript === true, turnId: currentTurnId });
        });
        return;
      }
      send("agent_finished", { ...data, turnId });
      return;
    }
    send(type, { ...data, turnId });
  }
  const delegation = !local && options.orchestrator;
  if (delegation) options.orchestrator!.bindEvents((type, data) => {
    ensureTurn();
    handleLifecycle(type, data);
  });
  // Everything above can wait, for example for an answer of the user: trust counts as of now.
  let trusted = false;
  if (!local) {
    try { trusted = await options.trusted?.() ?? false; }
    catch (error) {
      await dropUnusedCopies();
      throw error;
    }
  }
  const result = await options.runtime.run({
    native: options.native, skills: options.skills,
    ...(!local && options.agentSettings ? { preferences: externalAgentPreferences(options.agentSettings) } : {}),
    ...(delegation ? { orchestrator: options.orchestrator!.turn,
      ...(options.orchestratorMcp ? { orchestratorMcp: options.orchestratorMcp } : {}) } : {}),
    previousTurnId: uncertain && typeof prior?.vendorTurnId === "string" ? prior.vendorTurnId : undefined,
    async onTurnId(id) {
      vendorTurnId = id;
      if (session) await appendSessionEvent(session, { type: "meta", runtimeState: "running", vendorTurnId });
    },
    cwd: options.workspace, trusted, threadId: local ? session?.id : handoff ? undefined : previous?.threadId,
    ...(handoff && !local ? { requireResume: true } : {}), policy: options.policy, signal: options.signal,
    prompt, attachments: sentAttachments, selection: options.selection, mcpServers: options.mcpServers, canEdit: options.canEdit,
    onSteer: (handler) => options.registerSteer?.(handler),
    approve: (request) => options.approve(cleanRequest(request)),
    async interact(request) {
      const reply = await options.interact(cleanRequest(request));
      if (reply.allow && request.kind === "input" && Array.isArray(request.args.questions)) {
        for (const question of request.args.questions) {
          if (question?.isSecret && typeof question.id === "string" && reply.answers && Object.hasOwn(reply.answers, question.id)) {
            secrets.push(...reply.answers[question.id].filter(Boolean));
          }
        }
        secrets.sort((a, b) => b.length - a.length);
      }
      return reply;
    },
    async onThread(threadId) {
      if (local) {
        sessionId = threadId;
        await options.claimSession(threadId);
        send("session", threadId);
        return;
      }
      options.signal.throwIfAborted();
      if (!session) {
        session = await createSession({ id: chatId, workspace: options.workspace, penguinHome: options.penguinHome,
          projectId: options.projectId, model: options.runtime.id, title: (options.prompt || options.attachments[0]?.name || "New chat").slice(0, 80) });
        await options.claimSession(session.id);
      }
      const settings: ChatSettings = {
        permissionPreset: options.permissionPreset, ...(options.selection ? { runtimeSelection: options.selection } : {}),
      };
      if (handoff) {
        if (secrets.some((secret) => threadId.includes(secret))) throw new Error("Unsafe runtime metadata. The previous segment is still active.");
        // Same order as a new chat: the session, then the divider, then the user's message.
        sessionId = session.id;
        send("session", sessionId);
        await openSegment(session, threadId, { ...handoff.settings, ...settings });
      } else {
        if (!previous) await appendSessionEvent(session, { type: "meta", runtimeSegments: [
          { runtime: options.runtime.id, threadId, startEventIndex: 0, label: options.runtime.label },
        ] });
        await appendSessionEvent(session, { type: "meta", chatSettings: settings });
      }
      opened = true;
      if (!handoff) {
        sessionId = session.id;
        send("session", sessionId);
      }
      message(await appendSessionEvent(session, { type: "user", role: "user", content: options.prompt, attachments: options.messageAttachments, runtimeState: "running",
        ...runStartFields(session.id), ...(options.background ? { background: options.background } : {}) }));
    },
    onEvent(event) {
      if (event.type === "notice") {
        if (!(options.signal.aborted && event.name === "error")) {
          const data = scrubValue(event.data, false, true);
          if (TURN_NOTICES.has(event.name) && plain(data)) {
            // Live recovery and pause state, attached to the conversation turn for the UI.
            ensureTurn();
            send(event.name, { ...data, turnId });
          } else send(event.name, data);
        }
      } else if (event.type === "status") {
        // `target` and `message` can be cut off inside a secret. `phase` is one of Penguin's own words and always complete.
        const status = scrubValue(event.status, true);
        send("run_status", plain(status) && plain(event.status) && "phase" in event.status
          ? { ...status, phase: scrubValue(event.status.phase) } : status);
      }
      else if (event.type === "start") {
        textStream.reset();
        reasoningStream.reset();
        legacyTextLen = 0;
        ensureTurn();
        send("message_start", { responseId: options.responseId(event.turn), sessionId, role: "assistant", turnId });
        // Per-model-turn progress: the live turn counter for this run.
        send("turn_progress", { turn: event.turn, responseId: options.responseId(event.turn), sessionId: sessionId ?? null, turnId });
      } else if (event.type === "preview" && sessionId) {
        const view = chatMessage(sessionId, redactEvent(event.event), 0, false);
        if (!view) return;
        const { id: _id, eventIndex: _index, ...preview } = view;
        send("message", { ...preview, actions: [], preview: true, responseId: options.responseId(event.turn) });
      } else if (event.type === "message" && sessionId) {
        const view = chatMessage(sessionId, event.event, event.eventIndex, event.hasPreviousUser);
        if (!view) return;
        if (view.role === "assistant") {
          assistantEventIndex = event.eventIndex;
          assistantCalls = new Map((event.event.tool_calls ?? []).flatMap((call) => call.id ? [[call.id, call] as const] : []));
        }
        if (view.role === "user") {
          assistantEventIndex = undefined;
          assistantCalls = new Map();
          beginTurn(view.id, event.eventIndex, "guidance" in view && view.guidance ? "guidance" : "prompt");
        } else ensureTurn();
        const committed = segmentMessage(view, event.event, options.runtime.id, (session?.runtimeSegments.length ?? 0) > 1);
        // Same display as the saved timeline (chatTimeline) for this tool result.
        const call = view.role === "tool" && assistantEventIndex !== undefined && event.event.tool_call_id
          ? assistantCalls.get(event.event.tool_call_id) : undefined;
        const display = call ? historyToolDisplay(call.name, call.args, event.event.content) : undefined;
        send("message", { ...committed, responseId: event.turn !== undefined ? options.responseId(event.turn) : undefined,
          assistantEventIndex: view.role === "tool" ? assistantEventIndex : undefined, turnId, ...(display ? { display } : {}) });
      } else if (event.type === "text" || event.type === "reasoning") {
        const responseId = options.responseId(event.turn ?? 1);
        if (local) {
          if (event.type === "text") {
            const update = textStream.push(event.delta);
            if (!update) return;
            send("message_delta", { responseId, ...update });
            if (update.text !== undefined) {
              const rawDelta = update.text.slice(legacyTextLen);
              legacyTextLen = update.text.length;
              if (rawDelta) send("delta", rawDelta);
            } else if (!update.trim) {
              legacyTextLen += update.delta.length;
              if (update.delta) send("delta", update.delta);
            } else {
              // Legacy append-only `delta` cannot trim backward; track length without emitting stale text.
              legacyTextLen = Math.max(0, legacyTextLen - update.trim) + update.delta.length;
            }
          } else {
            // Older native builds sent cumulative snapshots; current ones send appended deltas.
            const update = event.snapshot ? reasoningStream.pushSnapshot(event.delta) : reasoningStream.push(event.delta);
            if (update) send("message_reasoning", { responseId, ...update });
          }
          return;
        }
        if (!event.delta) return;
        firstTokenMs ??= Date.now() - started;
        if (event.type === "text") {
          answer += event.delta;
          const update = textStream.push(event.delta);
          if (update) send("message_delta", { responseId, ...update });
        } else {
          reasoning += event.delta;
          const update = reasoningStream.push(event.delta);
          if (update) send("message_reasoning", { responseId, ...update });
        }
      } else if (event.type === "usage") {
        metadata = scrubValue(event.metadata) as ResponseMetadata;
        send("model_usage", metadata);
      } else if (event.type === "configuration") {
        configuration = scrubValue(redactEvent({ type: "meta", chatSettings: { runtimeConfiguration: event.configuration },
          timestamp: "" }).chatSettings?.runtimeConfiguration) as RuntimeConfiguration;
      } else if (event.type === "activity") {
        if (event.nativeEvent) {
          ensureTurn();
          if (LIFECYCLE.has(event.nativeEvent.type)) handleLifecycle(event.nativeEvent.type, event.nativeEvent.data);
          else {
            const data = scrubValue(event.nativeEvent.data);
            send(event.nativeEvent.type, data && typeof data === "object" && !Array.isArray(data) ? { ...data, turnId } : data);
          }
          return;
        }
        const name = redactSecretsInString(scrub(event.name));
        const output = event.output ? redactSecretsInString(scrub(event.output)) : tools.get(event.id)?.output;
        const status = redactSecretsInString(scrub(event.status));
        const command = event.command ? redactSecretsInString(scrub(event.command)) : undefined;
        const details = event.details ? scrubValue(event.details) as RuntimeActivityDetails : undefined;
        const display = runtimeActivityDisplay({ name, status, output, command, exitCode: event.exitCode, details });
        tools.set(event.id, { name, status, output, display });
        send("runtime_activity", { id: event.id, name, status, output, turnId, display });
      }
    },
  }).finally(dropUnusedCopies);
  if (result.error) {
    const cleaned = redactSecretsInString(scrub(plainErrorText(result.error)));
    result.error = cleaned || (result.end?.failure ? redactSecretsInString(scrub(describeRunEnd(result.end).text)) : "");
  } else if (result.end?.failure) {
    result.error = redactSecretsInString(scrub(describeRunEnd(result.end).text));
  }
  if (result.end?.error) result.end = { ...result.end, error: scrub(result.end.error) };
  if (local) {
    // Native runs report their own result; a provider rejection ends them before one exists.
    if (result.limit?.kind === "context") send("result", { stopReason: "failed", limit: result.limit });
    return result;
  }
  options.registerSteer?.(undefined);
  for (const tracked of trackedSubagents.values()) {
    if (tracked.display) continue;
    if (tracked.background && !options.signal.aborted) {
      // It keeps working: the turn saves it as started, and its outcome is saved with the message that delivers it.
      const display = runtimeActivityDisplay({ name: "delegate_task", status: "running", details: { kind: "subagent", agent: tracked.name,
        subagent: { id: tracked.id, name: tracked.name, status: "running", task: tracked.task.slice(0, SUBAGENT_TRANSCRIPT_LIMITS.task),
          background: true, delegated: true, ...(tracked.runtime ? { runtime: tracked.runtime } : {}),
          ...(tracked.runtimeLabel ? { runtimeLabel: tracked.runtimeLabel } : {}), ...(tracked.model ? { model: tracked.model } : {}),
          ...(tracked.provider ? { provider: tracked.provider } : {}) } } });
      tools.set(tracked.id, { name: "delegate_task", status: "running", display });
      continue;
    }
    handleLifecycle("agent_finished", {
      id: tracked.id, name: tracked.name,
      status: options.signal.aborted ? "stopped" : "failed",
      error: options.signal.aborted ? "Run stopped" : result.error || `${options.runtime.label} ended the turn before this subagent finished.`,
      ...(tracked.runtime ? { runtime: tracked.runtime } : {}),
      ...(tracked.runtimeLabel ? { runtimeLabel: tracked.runtimeLabel } : {}),
      ...(tracked.model ? { model: tracked.model } : {}),
      ...(tracked.provider ? { provider: tracked.provider } : {}),
      ...(tracked.delegated ? { delegated: true } : {}),
    });
  }
  await drain();
  const completed = result.state === "completed";
  const end = terminalRunEnd(result);
  const durationMs = Date.now() - started;
  if (session && opened) {
    if (configuration) await appendSessionEvent(session, { type: "meta", chatSettings: { runtimeConfiguration: configuration } });
    const content = redactSecretsInString(scrub(answer, !completed));
    const summary = redactStreamingReasoning(scrub(reasoning, !completed));
    const details = [...tools.values()].map(({ name, status, output }) =>
      `${name} (${status})${output ? `\n${output}` : ""}`).join("\n\n");
    if (content || summary) {
      const saved = await appendSessionEvent(session, {
        type: "assistant", role: "assistant", content, reasoning: summary || undefined,
        responseModel: metadata ?? { providerId: options.runtime.id, providerName: options.runtime.label, modelSource: "requested" },
        runtimeInterrupted: !completed,
      });
      // The final live message replaces the streaming preview. Only storage is bounded.
      message({ ...saved, event: { ...saved.event, content, reasoning: summary || undefined } }, options.responseId(1));
    }
    if (details) {
      // Structured displays let reloaded history show the same rows and sources; the text stays for older readers.
      const activities = storedActivities([...tools.entries()].flatMap(([id, { display }]) => display ? [{ id, display }] : []));
      const saved = await appendSessionEvent(session, {
        type: "tool", role: "tool", content: details, name: options.runtime.label, runtimeInterrupted: !completed,
        ...(activities.length ? { activities } : {}),
      });
      message({ ...saved, event: { ...saved.event, content: details } });
    }
    await appendSessionEvent(session, {
      type: "meta", ...runEndFields(end), vendorTurnId, ...(metadata ? {
        provider: metadata.providerId, providerName: metadata.providerName, model: metadata.requestedModel,
        contextWindow: metadata.contextWindow, contextTokens: metadata.contextTokens,
        contextTokensSource: metadata.contextTokensSource, runUsageDetails: metadata.usage,
        ...(metadata.rateLimits ? { rateLimits: metadata.rateLimits } : {}),
      } : {}),
      // Usage attribution by runtime; cache and cost stay absent unless reported.
      runtime: options.runtime.id,
      runDurationMs: durationMs, firstTokenMs,
    });
  }
  const stopReason = result.stopReason ?? (completed ? "complete" : result.state === "cancelled" ? "aborted" : "failed");
  send("result", { durationMs, firstTokenMs, stopReason, ...(result.limit ? { limit: result.limit } : {}) });
  return { ...result, end };
}
