import path from "node:path";
import { runtimeLink, appendSessionEvent, createSession, redactEvent, redactSecretsInString, redactStreamingReasoning,
  type Session, type SessionEvent } from "../sessions/index.js";
import type { SourceReference } from "../sources.js";
import type { ToolApprovalRequest, ResponseMetadata } from "../core/loop.js";
import type { AgentRuntime, RuntimeConfiguration, RuntimeMcpHttpServer, RuntimePolicy, RuntimeSelection } from "../runtime/agent.js";
import { chatMessage } from "./chat.js";
import type { PermissionPreset } from "./permissions.js";

export function externalChatMessage(sessionId: string, event: SessionEvent, eventIndex: number) {
  const message = chatMessage(sessionId, event, eventIndex, false);
  if (message) message.actions = message.actions.filter((action) => action === "copy");
  return message && { ...message, runtimeInterrupted: event.runtimeInterrupted === true };
}

export async function runExternalChat(options: {
  runtime: AgentRuntime; policy: RuntimePolicy; signal: AbortSignal; workspace: string; penguinHome: string;
  session?: Session; projectId: string; prompt: string; attachments: SourceReference[]; selection?: RuntimeSelection;
  permissionPreset?: PermissionPreset;
  mcpServers?: RuntimeMcpHttpServer[]; secrets?: string[];
  responseId: string; claimSession(id: string): Promise<void>;
  canEdit(file: string): Promise<boolean>;
  send(type: string, data: unknown): void; approve(request: ToolApprovalRequest): Promise<boolean>;
  /** Receives the runtime's steer handler, or undefined when it closes. */
  registerSteer?(steer: ((text: string) => Promise<boolean>) | undefined): void;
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
  let completed = false;
  const tools = new Map<string, { name: string; status: string; output?: string }>();
  const prompt = options.attachments.length
    ? `${options.prompt}\n\nAttached workspace paths:\n${options.attachments.map(({ path: file, kind }) =>
      `- ${JSON.stringify(path.relative(options.workspace, file))} (${kind})`).join("\n")}`
    : options.prompt;
  function message(saved: { event: SessionEvent; eventIndex: number }, responseId?: string) {
    options.send("message", { ...externalChatMessage(session!.id, saved.event, saved.eventIndex), responseId });
  }
  try {
    await options.runtime.run({
      cwd: options.workspace, threadId: previous?.threadId, policy: options.policy, signal: options.signal,
      prompt, attachments: options.attachments, selection: options.selection, mcpServers: options.mcpServers, canEdit: options.canEdit,
      onSteer: (handler) => options.registerSteer?.(handler),
      approve: (request) => options.approve({ ...request, tool: scrub(request.tool), reason: scrub(request.reason),
        args: scrubValue(redactEvent({ type: "meta", args: request.args, timestamp: "" }).args) as Record<string, unknown> }),
      async onThread(threadId) {
        if (!/^[\w.:-]{1,256}$/.test(threadId)) throw new Error("The runtime returned an invalid session identifier.");
        options.signal.throwIfAborted();
        if (!session) {
          session = await createSession({ workspace: options.workspace, penguinHome: options.penguinHome,
            projectId: options.projectId, model: options.runtime.id, title: (options.prompt || options.attachments[0]?.name || "New chat").slice(0, 80) });
          await options.claimSession(session.id);
        }
        if (!previous) await appendSessionEvent(session, { type: "meta", runtimeLink: { runtime: options.runtime.id, threadId } });
        await appendSessionEvent(session, { type: "meta", chatSettings: {
          permissionPreset: options.permissionPreset, ...(options.selection ? { runtimeSelection: options.selection } : {}),
        } });
        options.send("session", session.id);
        message(await appendSessionEvent(session, { type: "user", role: "user", content: options.prompt, attachments: options.attachments }));
      },
      onEvent(event) {
        if (event.type === "text" || event.type === "reasoning") {
          if (!event.delta) return;
          firstTokenMs ??= Date.now() - started;
          if (!answer && !reasoning) options.send("message_start", { responseId: options.responseId });
          if (event.type === "text") {
            answer = (answer + event.delta).slice(0, 52_000);
            options.send("message_delta", { responseId: options.responseId, text: redactStreamingReasoning(scrub(answer, true)) });
          } else {
            reasoning = (reasoning + event.delta).slice(0, 28_000);
            options.send("message_reasoning", { responseId: options.responseId, text: redactStreamingReasoning(scrub(reasoning, true)) });
          }
        } else if (event.type === "usage") {
          metadata = scrubValue(event.metadata) as ResponseMetadata;
          options.send("model_usage", metadata);
        } else if (event.type === "configuration") {
          configuration = scrubValue(redactEvent({ type: "meta", chatSettings: { runtimeConfiguration: event.configuration },
            timestamp: "" }).chatSettings?.runtimeConfiguration) as RuntimeConfiguration;
        } else if (event.type === "activity") {
          if (tools.size >= 128 && !tools.has(event.id)) return;
          const name = redactSecretsInString(scrub(event.name)).slice(0, 200);
          const output = event.output ? redactSecretsInString(scrub(event.output)).slice(0, 2000) : tools.get(event.id)?.output;
          const status = redactSecretsInString(scrub(event.status)).slice(0, 100);
          tools.set(event.id, { name, status, output });
          options.send("runtime_activity", { name, status, output });
        }
      },
    });
    completed = true;
  } finally {
    options.registerSteer?.(undefined);
    const durationMs = Date.now() - started;
    if (session && configuration) await appendSessionEvent(session, { type: "meta", chatSettings: { runtimeConfiguration: configuration } });
    if (session && (answer || reasoning || tools.size || metadata)) {
      // Keep session JSONL records under the existing event limit, including escapes.
      const content = [...redactSecretsInString(scrub(answer, !completed))].slice(0, 10_000).join("") +
        (answer.length > 10_000 ? "\n…[response shortened to fit the saved chat]" : "");
      const summary = [...redactStreamingReasoning(scrub(reasoning, !completed))].slice(0, 4000).join("");
      const details = [...tools.values()].map(({ name, status, output }) =>
        `${name} (${status})${output ? `\n${output}` : ""}`).join("\n\n");
      if (content || summary) message(await appendSessionEvent(session, redactEvent({
        type: "assistant", role: "assistant", content, reasoning: summary || undefined,
        responseModel: metadata ?? { providerId: options.runtime.id, providerName: options.runtime.label, modelSource: "requested" },
        runtimeInterrupted: !completed, timestamp: new Date().toISOString(),
      })), options.responseId);
      if (details) message(await appendSessionEvent(session, {
        type: "tool", role: "tool", content: [...details].slice(0, 6000).join(""), name: options.runtime.label,
      }));
      await appendSessionEvent(session, {
        type: "meta", ...(metadata ? {
          provider: metadata.providerId, providerName: metadata.providerName, model: metadata.requestedModel,
          contextWindow: metadata.contextWindow,
          contextTokens: metadata.contextTokens, contextTokensSource: metadata.contextTokensSource,
          runUsageDetails: metadata.usage,
        } : {}),
        runDurationMs: durationMs, firstTokenMs,
      });
    }
    options.send("result", { durationMs, firstTokenMs, stopReason: completed ? "complete" : options.signal.aborted ? "aborted" : undefined });
  }
}
