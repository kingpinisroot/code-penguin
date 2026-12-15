import path from "node:path";
import { runtimeLink, appendRuntimeSegment, appendSessionEvent, createSession, redactEvent, redactSecretsInString, redactStreamingReasoning,
  type ChatSettings, type Session, type SessionEvent } from "../sessions/index.js";
import type { MainOptions } from "../cli.js";
import type { SourceReference } from "../sources.js";
import type { ToolApprovalRequest, ResponseMetadata } from "../core/loop.js";
import type { AgentRuntime, RuntimeInteraction, InteractionResponse, RuntimeConfiguration, RuntimeMcpHttpServer, RuntimePolicy, RuntimeSelection } from "../runtime/agent.js";
import { chatMessage, segmentMessage, turnIdFor } from "./chat.js";
import { historyToolDisplay, runtimeActivityDisplay, storedActivities, type RuntimeActivityDetails,
  type ToolDisplay } from "../core/tool-display.js";
import type { PermissionPreset } from "./permissions.js";

export async function runRuntimeChat(options: {
  native?: MainOptions;
  skills?: Array<{ name: string; instructions: string }>;
  messageAttachments: SourceReference[];
  interact(request: RuntimeInteraction): Promise<InteractionResponse>;
  runtime: AgentRuntime; policy: RuntimePolicy; signal: AbortSignal; workspace: string; penguinHome: string;
  session?: Session; projectId: string; prompt: string; attachments: SourceReference[]; selection?: RuntimeSelection;
  permissionPreset?: PermissionPreset;
  mcpServers?: RuntimeMcpHttpServer[]; secrets?: string[];
  responseId(turn: number): string; claimSession(id: string): Promise<void>;
  canEdit(file: string): Promise<boolean>;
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
}) {
  let session = options.session;
  const previous = session && runtimeLink(session.events);
  const started = Date.now();
  let firstTokenMs: number | undefined;
  const secrets = (options.secrets ?? []).filter(Boolean).sort((a, b) => b.length - a.length);
  function scrub(text: string, streaming = false) {
    const redacted = secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
    let withheld = 0;
    if (streaming) {
      // The next delta can complete a credential that is currently split across chunks.
      for (const secret of secrets) {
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
  function scrubValue(value: unknown): unknown {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(scrubValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubValue(item)]));
    }
    return value;
  }
  let answer = "";
  let reasoning = "";
  let metadata: ResponseMetadata | undefined;
  let configuration: RuntimeConfiguration | undefined;
  const local = options.runtime.session === "local";
  let sessionId: string | undefined;
  let assistantEventIndex: number | undefined;
  let assistantCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  let lastReasoning = "";
  let opened = false;
  let vendorTurnId: string | undefined;
  const handoff = options.handoff;
  const prior = session?.events.slice(previous?.startEventIndex).reverse().find((event) => event.runtimeState);
  // A handoff opens a new thread: the previous runtime's interrupted turn is not repeated there.
  const uncertain = !local && !handoff && (prior?.runtimeState === "failed" || prior?.runtimeState === "running");
  if (uncertain) {
    options.send("log", "The last turn may have run before disconnecting. Check its effects before repeating any actions.");
    const last = session?.events.slice().reverse().find(({ type }) => type === "user");
    if (last?.content === redactSecretsInString(options.prompt) && !await options.approve({ tool: "Repeat interrupted request",
      args: {}, turn: 1, reason: "The previous request may already have run. Send it again?" })) {
      return { state: "cancelled" as const, code: 0 };
    }
  }
  const tools = new Map<string, { name: string; status: string; output?: string; display?: ToolDisplay }>();
  const userPrompt = !local && options.attachments.length
    ? `${options.prompt}\n\nAttached workspace paths:\n${options.attachments.map(({ path: file, kind }) =>
      `- ${JSON.stringify(path.relative(options.workspace, file))} (${kind})`).join("\n")}`
    : options.prompt;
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
    options.send("turn_start", { turnId, sessionId, userEventIndex, cause });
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
    options.send("message", { ...segmentMessage(view, saved.event, options.runtime.id, true), responseId, turnId });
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
  const result = await options.runtime.run({
    native: options.native, skills: options.skills,
    previousTurnId: uncertain && typeof prior?.vendorTurnId === "string" ? prior.vendorTurnId : undefined,
    async onTurnId(id) {
      vendorTurnId = id;
      if (session) await appendSessionEvent(session, { type: "meta", runtimeState: "running", vendorTurnId });
    },
    cwd: options.workspace, threadId: local ? session?.id : handoff ? undefined : previous?.threadId,
    ...(handoff && !local ? { requireResume: true } : {}), policy: options.policy, signal: options.signal,
    prompt, attachments: options.attachments, selection: options.selection, mcpServers: options.mcpServers, canEdit: options.canEdit,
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
      }
      return reply;
    },
    async onThread(threadId) {
      if (local) {
        sessionId = threadId;
        await options.claimSession(threadId);
        options.send("session", threadId);
        return;
      }
      options.signal.throwIfAborted();
      if (!session) {
        session = await createSession({ workspace: options.workspace, penguinHome: options.penguinHome,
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
        options.send("session", sessionId);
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
        options.send("session", sessionId);
      }
      message(await appendSessionEvent(session, { type: "user", role: "user", content: options.prompt, attachments: options.messageAttachments, runtimeState: "running" }));
    },
    onEvent(event) {
      if (event.type === "notice") {
        if (!(options.signal.aborted && event.name === "error")) options.send(event.name, event.data);
      } else if (event.type === "status") options.send("run_status", event.status);
      else if (event.type === "start") {
        lastReasoning = "";
        ensureTurn();
        options.send("message_start", { responseId: options.responseId(event.turn), sessionId, role: "assistant", turnId });
      } else if (event.type === "preview" && sessionId) {
        const view = chatMessage(sessionId, redactEvent(event.event), 0, false);
        if (!view) return;
        const { id: _id, eventIndex: _index, ...preview } = view;
        options.send("message", { ...preview, actions: [], preview: true, responseId: options.responseId(event.turn) });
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
        options.send("message", { ...committed, responseId: event.turn !== undefined ? options.responseId(event.turn) : undefined,
          assistantEventIndex: view.role === "tool" ? assistantEventIndex : undefined, turnId, ...(display ? { display } : {}) });
      } else if (event.type === "text" || event.type === "reasoning") {
        const responseId = options.responseId(event.turn ?? 1);
        if (local) {
          if (event.type === "text") {
            options.send("delta", event.delta);
            options.send("message_delta", { responseId, delta: event.delta });
          } else {
            const next = redactStreamingReasoning(event.delta);
            if (next === lastReasoning) return;
            const update = lastReasoning && next.startsWith(lastReasoning)
              ? { delta: next.slice(lastReasoning.length) } : { text: next };
            lastReasoning = next;
            options.send("message_reasoning", { responseId, ...update });
          }
          return;
        }
        if (!event.delta) return;
        firstTokenMs ??= Date.now() - started;
        if (event.type === "text") {
          answer += event.delta;
          options.send("message_delta", { responseId, text: redactStreamingReasoning(scrub(answer, true)) });
        } else {
          reasoning += event.delta;
          options.send("message_reasoning", { responseId, text: redactStreamingReasoning(scrub(reasoning, true)) });
        }
      } else if (event.type === "usage") {
        metadata = scrubValue(event.metadata) as ResponseMetadata;
        options.send("model_usage", metadata);
      } else if (event.type === "configuration") {
        configuration = scrubValue(redactEvent({ type: "meta", chatSettings: { runtimeConfiguration: event.configuration },
          timestamp: "" }).chatSettings?.runtimeConfiguration) as RuntimeConfiguration;
      } else if (event.type === "activity") {
        if (event.nativeEvent) {
          ensureTurn();
          const data = event.nativeEvent.data;
          options.send(event.nativeEvent.type, data && typeof data === "object" && !Array.isArray(data) ? { ...data, turnId } : data);
          return;
        }
        const name = redactSecretsInString(scrub(event.name));
        const output = event.output ? redactSecretsInString(scrub(event.output)) : tools.get(event.id)?.output;
        const status = redactSecretsInString(scrub(event.status));
        const command = event.command ? redactSecretsInString(scrub(event.command)) : undefined;
        const details = event.details ? scrubValue(event.details) as RuntimeActivityDetails : undefined;
        const display = runtimeActivityDisplay({ name, status, output, command, exitCode: event.exitCode, details });
        tools.set(event.id, { name, status, output, display });
        options.send("runtime_activity", { id: event.id, name, status, output, turnId, display });
      }
    },
  });
  if (result.error) result.error = redactSecretsInString(scrub(result.error));
  if (local) {
    // Native runs report their own result; a provider rejection ends them before one exists.
    if (result.limit?.kind === "context") options.send("result", { stopReason: "failed", limit: result.limit });
    return result;
  }
  options.registerSteer?.(undefined);
  const completed = result.state === "completed";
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
      type: "meta", runtimeState: result.state, vendorTurnId, ...(metadata ? {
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
  options.send("result", { durationMs, firstTokenMs, stopReason, ...(result.limit ? { limit: result.limit } : {}) });
  return result;
}
