// PENGUIN: Run routes: approvals, active runs and their event streams, stop, pause and guidance, the preview, and the runs themselves.
//
//   POST   /api/approval                       decide an open approval, optionally denying with an instruction
//   GET    /api/runs                           the window's active runs
//   GET    /api/approvals                      open approvals of every run (redacted)
//   GET    /api/runs/:id                       one run; GET /api/runs/:id/events reattaches to its stream
//   POST   /api/stop                           stop a run; POST /api/subagent/stop stops one helper
//   POST   /api/pause                          pause a run at its next safe boundary
//   POST   /api/steer                          guide a run; POST /api/steer/cancel withdraws queued guidance
//   GET    /api/preview                        preview status; POST /api/preview/start and /api/preview/stop
//   POST   /api/run                            run a chat turn and stream its events
//   POST   /api/sessions/:id/regenerate        answer a message again, streamed like /api/run
//   POST   /api/tool                           run one tool; POST /api/tools lists them
//
// The server calls these handlers last: handleRunRoute answers every path no other module took with 404.
// See CONCURRENT_RUNS_CONTRACT.md and RUN_TURNS_CONTRACT.md.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BROWSER_BUSY_REASON, browserUnavailableReason, type BrowserBindOptions } from "../browser/agent.js";
import { DEFAULT_SUBAGENTS, sessionHistory } from "../cli.js";
import type { PenguinConfig } from "../config/index.js";
import { backgroundMarker, GUIDANCE_LIMITS, GuidanceQueue, type GuidanceUpdate } from "../core/guidance.js";
import type { ToolApprovalRequest } from "../core/loop.js";
import type { ProviderToolCall } from "../llm/provider.js";
import { isReasoningMode } from "../llm/reasoning.js";
import { configuredTarget } from "../llm/registry.js";
import { McpManager } from "../mcp/client.js";
import type { McpServerDef } from "../mcp/index.js";
import type { MemoryFileManager } from "../memory/filesystem.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionRule } from "../permissions/index.js";
import { activePluginComponents, type InstalledPlugin, type PluginRegistry } from "../plugins/index.js";
import { EXTERNAL_RUNTIME_IDS, type AgentRuntime, type InteractionResponse, type RuntimeMcpHttpServer, type RuntimeOrchestratorMcp,
  type RuntimeTerminal } from "../runtime/agent.js";
import { hookId } from "../runtime/capabilities.js";
import { isReservedOrchestratorName, PENGUIN_SHELL_RUNTIMES, SHELL_TOOL_SPEC } from "../runtime/orchestrator-tools.js";
import { defaultRuntime, runtimeFor, runtimes } from "../runtime/registry.js";
import { runtimeExecutable } from "../runtime/rpc.js";
import { readRuntimeSettings } from "../runtime/settings.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { chatSettings, isResponseAnchor, loadSession, PAYLOAD_TRUNCATED_MARKER, redactPayloadDetailed, redactSecretsInString, runtimeLink,
  runtimeMessages, type ChatSettings, type Session } from "../sessions/index.js";
import { selectedSessionEvents } from "../sessions/variants.js";
import type { AgentSource, SourceReference } from "../sources.js";
import type { SubagentTranscriptStore } from "../subagents/transcript.js";
import { resolveAllowedToolPath } from "../tools/fsutil.js";
import { priceFor } from "../usage/cost.js";
import { ASK_USER_LIMITS, desktopTools, externalDesktopTools, externalShellTools, type AgentGit, type ChatSecrets, type DesktopToolBinding,
  type ExternalShell } from "./agent-tools.js";
import { approvalRisk, createRunApprovalCache } from "./approval-cache.js";
import { ArtifactCapture } from "./artifact-capture.js";
import type { Artifact, ArtifactStore } from "./artifacts.js";
import { parsePluginMention, parseSlashPrompt, type ChatCommand } from "./chat.js";
import { delegateMcpLoader } from "./delegate-mcp.js";
import { gitCommit, gitCommitPreview, gitPullRequest, gitPush, gitStage, type GitWriteScope } from "./git-write.js";
import { buildHandoff } from "./handoff.js";
import { bodyOf, json, responseSink } from "./http-core.js";
import { draftView } from "./memory-drafts-api.js";
import type { MemoryDraft, MemoryDraftStore } from "./memory-drafts.js";
import { backgroundOutcomes, backgroundResultsMessage, backgroundSource, createRunOrchestrator, groupNativeProviders, ORCHESTRATOR_MCP_NAME,
  ORCHESTRATOR_MCP_PATH, ORCHESTRATOR_TOOL_NAMES, policySecurity, type NativeChildSecurity, type OrchestratorRegistry,
  type RunOrchestrator } from "./orchestrator.js";
import { markPastedImagesUsed } from "./pasted-images.js";
import { resolveEffectiveAccess } from "./permissions.js";
import { PreviewError, type WorkspacePreview } from "./preview-server.js";
import { normalizeSources, type DesktopProject } from "./projects-api.js";
import { desktopModelDetails, desktopModelPrice, desktopPrices, desktopReasoningDefault, desktopTarget } from "./providers.js";
import { RequestError, record } from "./request.js";
import { approvalSummary, recordRunUsage, RUN_LIMITS, type ApprovalDecisionDetail, type ApprovalKind, type PendingApproval, type RunPhase,
  type RunRegistry, type RunSlot } from "./run-registry.js";
import { runRuntimeChat } from "./runtime-chat.js";
import { mcpShareRuntimes, type prepareRuntimeMcp } from "./runtime-mcp.js";
import { activePermissionPreset, assertModelSelection, desktopFallbacks, modelSelection, permissionFallback, planRuntimeTurn,
  providerModels } from "./runtime-plan.js";
import { isSecretName, scrubSecretValue, SECRET_LIMITS, secretValueError, type SecretVault } from "./secret-vault.js";
import type { DesktopBrowser, DesktopBrowserHost, DesktopNotification, DesktopPreferences } from "./server.js";
import { assertModelEnabled, desktopChatSettings } from "./sessions-api.js";
import { MAX_PROXIED_STDIO_PER_RUN, type StdioMcpProxyRegistration, type StdioMcpProxyRegistry } from "./stdio-mcp-proxy.js";
import { TurnCheckpointRecorder, WorkbenchError, type TurnCheckpointStore, type WorkbenchScope } from "./workbench.js";

export interface RunRouteContext {
  settings: {
    browser?: () => DesktopBrowser | undefined;
    preferences?: { key(id: string): Promise<string | undefined> };
  };
  /** The server's own `127.0.0.1:port`, for the loopback MCP endpoints. */
  host: string;
  penguinHome: string;
  selectedProjectId?: string;
  /** How long a run continues after its last client stream closed. */
  detachGraceMs: number;
  pluginRegistry: PluginRegistry;
  runs: RunRegistry;
  /** Plugins loaded by each active run. Their files must stay on disk until it ends. */
  runPlugins: Map<string, ReadonlySet<string>>;
  preview: WorkspacePreview;
  artifactStore: ArtifactStore;
  memoryDrafts: MemoryDraftStore;
  subagentTranscripts: SubagentTranscriptStore;
  turnCheckpoints: TurnCheckpointStore;
  orchestrators: OrchestratorRegistry;
  secretVault: SecretVault;
  stdioMcpProxies: StdioMcpProxyRegistry;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** The run that holds a single (non-pooled) workbench browser. Reads and writes reach the server's own value. */
  browserOwner: string | undefined;
  /** Throws 409 while an exclusive operation or a run of this conversation is active. */
  sessionGuard(sessionId: string): void;
  sessionById(id: string): Promise<Session>;
  /** Takes the conversation's run lease; the result releases it. */
  claimSession(sessionId: string, runId: string): Promise<() => Promise<void>>;
  projectState(): { selectedProjectId?: string };
  /** `runPrefs` offers only enabled models, plus the one the chat already selected; `savedPrefs` has all of them. */
  chatContext(requestedProject: unknown, session?: Session): {
    project: DesktopProject; projectId: string; runWorkspace: string; runPrefs: DesktopPreferences; savedPrefs: DesktopPreferences;
  };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  desktopOverrides(runPrefs: DesktopPreferences): Partial<PenguinConfig>;
  workbenchContext(projectParam: string | null, requireActive?: boolean, sessionParam?: unknown): Promise<{ scope: WorkbenchScope }>;
  trustFor(workspace: string): Promise<boolean>;
  /** CLI flags of a native run in this workspace. */
  runFlags(target: string): Promise<string[]>;
  /** Runs one Git write after the previous one of the same repository folder. */
  serialGitWrite<T>(folder: string, write: () => Promise<T>): Promise<T>;
  memoryForProject(project: DesktopProject, fallbackWorkspace?: string): { manager: MemoryFileManager };
  commandsFor(runWorkspace: string, runPrefs: DesktopPreferences): Promise<ChatCommand[]>;
  /** Runs a built-in slash command that needs no model turn. */
  nativeCommand(name: string, args: string, session: Session | undefined, runWorkspace: string, runPrefs: DesktopPreferences,
    hints: Record<string, unknown>): Promise<object>;
  inventoryFor(config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences): Promise<{
    activeIds(runtime: AgentRuntime): Promise<Set<string>>;
  }>;
  runtimeMcp(runtime: AgentRuntime, ids: Set<string>, cwd: string, servers: PenguinConfig["mcpServers"],
    unavailable: (name: string) => void): ReturnType<typeof prepareRuntimeMcp>;
  /** The preview's workspace scope; stops a preview of another project or folder first. */
  previewScope(projectId: string, sessionId?: unknown): Promise<WorkbenchScope>;
  stopPreview(): Promise<void>;
  /** Sends an event to every workbench event stream of a project. */
  broadcast(projectId: string | undefined, event: object): void;
  artifactEvent(sessionId: string, action: "created" | "updated" | "removed", artifact: Partial<Artifact> & { id: string }): object;
  draftEvent(action: "proposed" | "accepted" | "dismissed", draft: MemoryDraft): object;
  /** Shows an OS notification if the user's settings allow it. */
  notify(note: Omit<DesktopNotification, "silent">): void;
}

/** Paths handleRunControlRoute may answer. The server checks it first, so other routes do not wait for this handler. */
export const RUN_CONTROL_ROUTES = /^\/api\/(?:approvals?$|runs(?:\/|$)|stop$|subagent\/stop$|pause$|steer(?:\/cancel)?$|preview(?:\/(?:start|stop))?$)/;

function agentSources(project: SourceReference[], attachments: SourceReference[]): AgentSource[] {
  return [
    ...project.map((source) => ({ ...source, id: `project-${source.id}`, scope: "project" as const })),
    ...attachments.map((source) => ({ ...source, id: `attachment-${source.id}`, scope: "conversation" as const })),
  ];
}

/** Longest approval tool name and reason kept for storage and re-delivery. */
const APPROVAL_TEXT_LIMITS = { tool: 200, reason: 4096 } as const;
/** How long POST /api/approval waits for an immediate-steering runtime to take a deny-with-instruction note. */
const APPROVAL_STEER_TIMEOUT_MS = 10_000;

function boundedApprovalText(text: string, limit: number): { text: string; truncated: boolean } {
  return text.length <= limit ? { text, truncated: false } : { text: `${text.slice(0, limit)}${PAYLOAD_TRUNCATED_MARKER}`, truncated: true };
}

/** A run label or notification title: credentials redacted, then cut to `limit` characters. */
export function redactedLabel(text: string | null | undefined, limit: number): string | null {
  if (!text) return null;
  // Redact a bounded head only (prompts can be long), with room for a credential that straddles the cut.
  const redacted = redactSecretsInString(text.slice(0, limit + 1024));
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit - 1)}…`;
}

/** Turns an external lead gets for background results in one run, so a lead that keeps delegating cannot loop forever. */
const BACKGROUND_WAKE_LIMIT = 8;

/** Coarse run phase for the cockpit, from the run's own stream events. */
function trackPhase(slot: RunSlot, type: string, data: unknown): void {
  const item = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const name = typeof item.name === "string" ? item.name.slice(0, 120) : null;
  const next: [RunPhase, string | null] | undefined =
    type === "message_start" || type === "message_delta" || type === "delta" ? ["responding", null]
      : type === "message_reasoning" ? ["thinking", null]
        : type === "tool_start" ? ["tool", name]
          : type === "tool_end" || type === "tool_error" || type === "turn_start" ||
            (type === "agent_finished" && !slot.subagents.list().length) ? ["thinking", null]
            : type === "agent_started" ? ["delegating", name]
              : type === "background" && item.action === "waiting" ? ["delegating", "Waiting for background tasks"]
              : type === "result" || type === "finished" ? ["finishing", null]
                : undefined;
  if (next) [slot.phase, slot.phaseDetail] = next;
}

/** Keep the run's view of queued guidance in step with its queue. */
function trackGuidance(slot: RunSlot, update: GuidanceUpdate): void {
  if (update.status === "queued") {
    slot.guidanceItems.set(update.id, { id: update.id, status: "queued", priority: update.priority === "steer" ? "steer" : "queue",
      text: (update.text ?? "").slice(0, 2000), submittedAt: update.at });
  } else slot.guidanceItems.delete(update.id);
}

/** Decisions about active runs and the preview. */
export async function handleRunControlRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: RunRouteContext): Promise<boolean> {
  const { selectedProjectId, detachGraceMs, runs, preview, previewScope, stopPreview } = ctx;
  const { pathname, searchParams } = url;
  if (request.method === "POST" && pathname === "/api/approval") {
    const { id, allow, answers, content, remember, runId, instruction } = await bodyOf(request);
    // Approval IDs are unique across runs; `runId` is optional and, when sent, must match.
    const approval = runs.byApproval(id);
    if (!approval || (runId !== undefined && approval.slot.id !== runId)) throw new RequestError(409, "This approval has expired.", "approval_expired");
    if (typeof allow !== "boolean") throw new RequestError(400, "Choose Allow once or Deny.");
    if (answers !== undefined && Object.values(record(answers)).some((values) =>
      !Array.isArray(values) || values.some((value) => typeof value !== "string"))) {
      throw new RequestError(400, "Answers must map question IDs to arrays of strings.");
    }
    // Deny with instruction: the note reaches the run as steering guidance, so
    // the agent learns what to do instead of retrying the denied action.
    let note: string | undefined;
    if (instruction !== undefined && instruction !== null && instruction !== "") {
      if (allow) throw new RequestError(400, "An instruction can only accompany Deny.", "invalid_instruction");
      if (typeof instruction !== "string" || !instruction.trim() || Buffer.byteLength(instruction) > GUIDANCE_LIMITS.textBytes) {
        throw new RequestError(400, "Enter an instruction under 32 KiB.", "invalid_instruction");
      }
      note = instruction.trim();
    }
    const { slot } = approval;
    // Delegates take no guidance and subagents read none of the lead's: a note on
    // their request reaches the lead agent only, and the reply says so.
    const requester = slot.pending.get(String(id))?.requester;
    type Delivery = ({ status: "queued"; guidanceId: string; position: number } | { status: "immediate" } |
      { status: "not_delivered"; reason: "run_closed" | "runtime_rejected" | "steering_unsupported" | "steer_timeout" }) &
      { target: "lead"; requester?: "delegate" | "subagent" };
    const routed = { target: "lead" as const, ...(requester ? { requester } : {}) };
    let delivery: Delivery | undefined;
    if (note && slot.kind === "chat" && slot.guidance) {
      // Native runs: queued as steering before the denial is released, so the
      // next model-turn boundary (right after the denied tool) delivers it.
      const submitted = slot.guidance.submit(note, "steer");
      if (submitted.accepted) delivery = { status: "queued", guidanceId: submitted.id, position: submitted.position, ...routed };
      else if (submitted.reason === "full") {
        // Nothing was decided: the approval stays open so the user can retry or deny without a note.
        throw new RequestError(429, `At most ${GUIDANCE_LIMITS.pending} guidance messages can wait at once.`, "guidance_queue_full");
      } else if (submitted.reason === "invalid") throw new RequestError(400, "Enter an instruction under 32 KiB.", "invalid_instruction");
      else delivery = { status: "not_delivered", reason: "run_closed", ...routed };
    }
    approval.decide({ allow, remember: remember === true, answers: answers as Record<string, string[]> | undefined,
      content: content === undefined ? undefined : record(content) },
    note ? { instruction: redactedLabel(note, 2000) ?? undefined } : undefined);
    if (note && !delivery) {
      // Immediate-steering runtimes take the note once the denial has been released.
      // Bounded: the denial is already applied, so a stalled runtime must not hold the request open.
      if (slot.kind === "chat" && slot.steer) {
        let timer: NodeJS.Timeout | undefined;
        const steered = await Promise.race([
          slot.steer(note).then((accepted) => accepted ? "accepted" as const : "rejected" as const, () => "rejected" as const),
          new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), APPROVAL_STEER_TIMEOUT_MS); }),
        ]).finally(() => clearTimeout(timer));
        delivery = steered === "accepted" ? { status: "immediate", ...routed }
          : { status: "not_delivered", reason: steered === "timeout" ? "steer_timeout" : "runtime_rejected", ...routed };
      } else delivery = { status: "not_delivered", reason: "steering_unsupported", ...routed };
    }
    const live = runs.get(slot.id);
    json(response, { decided: true, id, runId: slot.id, sessionId: slot.sessionId ?? null, allow,
      remember: allow && remember === true, ...(delivery ? { instruction: delivery } : {}),
      run: live ? runs.summary(live) : null, approvals: live ? runs.pendingApprovals({ runId: slot.id }) : [] });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/runs") {
    // The window's active runs, so a reloaded renderer can reattach state.
    json(response, { limit: runs.limit, runs: runs.list(), pendingApprovals: runs.pendingApprovals().length,
      detachGraceMs, now: Date.now() });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/approvals") {
    // Every open approval of the window, redacted, so any view can decide it with POST /api/approval.
    const optional = (name: string) => searchParams.get(name) || undefined;
    json(response, { approvals: runs.pendingApprovals({ sessionId: optional("session") ?? optional("sessionId"),
      projectId: optional("projectId"), runId: optional("runId") }), timeoutMs: RUN_LIMITS.approvalTimeoutMs, now: Date.now() });
    return true;
  }
  const runRoute = pathname.match(/^\/api\/runs\/([A-Za-z0-9._:-]{1,128})(\/events)?$/);
  if (request.method === "GET" && runRoute) {
    const [, runId, events] = runRoute;
    const slot = runs.get(runId);
    const ended = slot ? undefined : runs.ended(runId);
    const endedView = ended ? (({ log, ...rest }) => ({ ...rest, reattachable: Boolean(log && !log.closed) }))(ended) : undefined;
    if (!slot && !endedView) throw new RequestError(404, "This run is unknown or ended too long ago.", "run_not_found");
    if (!events) {
      json(response, slot
        ? { active: true, run: { ...runs.summary(slot), approvals: runs.pendingApprovals({ runId }), started: slot.info.started ?? null } }
        : { active: false, run: endedView });
      return true;
    }
    const afterParam = searchParams.get("after") ?? "0";
    if (!/^\d{1,15}$/.test(afterParam)) throw new RequestError(400, "after must be a sequence number.", "invalid_parameter", { parameter: "after" });
    const after = Number(afterParam);
    const log = slot?.events ?? ended?.log;
    if (!log || log.closed) throw new RequestError(409, "This run has already ended.", "run_ended", { run: endedView ?? null });
    if (log.subscribers > RUN_LIMITS.subscribers) {
      throw new RequestError(429, "Too many streams are attached to this run.", "too_many_streams", { limit: RUN_LIMITS.subscribers });
    }
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
    response.flushHeaders();
    if (response.destroyed) return true;
    const sink = responseSink(response);
    const line = (type: string, data: unknown) => JSON.stringify({ type, data, at: Date.now() }) + "\n";
    log.attach(sink, after,
      (replay) => [line("attached", { run: slot ? runs.summary(slot) : endedView, started: slot?.info.started ?? null, replay,
        detachGraceMs })],
      // Open approvals whose event is not part of the replay are delivered again (redacted).
      () => slot ? runs.pendingApprovals({ runId }).filter((item) => item.eventSeq === null || item.eventSeq <= after ||
        !log.retains(item.eventSeq)).map((item) => line("approval", { ...item, redelivered: true })) : []);
    request.on("close", () => log.detach(sink));
    response.on("close", () => log.detach(sink));
    return true;
  }
  if (request.method === "POST" && pathname === "/api/stop") {
    const { id } = await bodyOf(request);
    // Stops exactly this run; other conversations keep running.
    const slot = runs.get(id);
    if (!slot) throw new RequestError(409, "This run has already ended.", "run_ended");
    slot.abort.abort();
    json(response, { stopping: true, id: slot.id, sessionId: slot.sessionId ?? null });
    return true;
  }
  if (request.method === "POST" && pathname === "/api/subagent/stop") {
    const { id, subagentId } = await bodyOf(request);
    const slot = runs.get(id);
    if (!slot) throw new RequestError(409, "This run has already ended.", "run_ended");
    const agent = slot.subagents.get(subagentId);
    if (!agent) throw new RequestError(409, "This subagent has already finished.", "subagent_ended");
    // Helpers a vendor runtime runs inside its own process end only with the run.
    if (!slot.subagents.controls.has(agent.id)) {
      throw new RequestError(409, "This subagent can only be stopped together with the run.", "subagent_not_stoppable");
    }
    // Announce it first: denying its open approvals must not read as "working again".
    if (agent.status !== "stopping") {
      const data = { id: agent.id, status: "stopping" };
      slot.subagents.track("agent_status", data);
      slot.events.push("agent_status", data);
    }
    slot.subagents.controls.stop(agent.id);
    for (const approval of [...slot.pending.values()]) {
      if (approval.subagentId === agent.id) slot.approvals.get(approval.id)?.({ allow: false });
    }
    json(response, { stopping: true, id: slot.id, subagentId: agent.id });
    return true;
  }
  if (request.method === "POST" && pathname === "/api/pause") {
    const { id } = await bodyOf(request);
    // Pauses exactly this run at its next safe boundary: a running tool
    // finishes, unstarted calls are recorded as not run, /continue resumes.
    const slot = runs.requestPause(id);
    json(response, { pausing: true, id: slot.id, sessionId: slot.sessionId ?? null });
    return true;
  }
  if (request.method === "POST" && pathname === "/api/steer") {
    const { id, text, mode, attachments } = await bodyOf(request);
    if (mode !== undefined && mode !== "queue" && mode !== "steer") {
      throw new RequestError(400, "Choose queue or steer mode.", "invalid_guidance");
    }
    // Guidance is text only. A follow-up with attachments waits for the run
    // to end and starts the next one (POST /api/run with `attachments`).
    if (Array.isArray(attachments) ? attachments.length > 0 : attachments !== undefined) {
      throw new RequestError(400, "Guidance cannot carry attachments. Queue the message for after this run.", "guidance_attachments_unsupported");
    }
    const priority = mode === "steer" ? "steer" : "queue";
    // Guidance only reaches the run it names, never another conversation's run.
    const active = runs.get(id);
    if (!active || active.kind !== "chat") throw new RequestError(409, "This run has already ended.", "run_ended");
    if (!active.steer && !active.guidance) throw new RequestError(400, "The selected runtime does not accept steering.", "steering_unsupported");
    if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > GUIDANCE_LIMITS.textBytes) {
      throw new RequestError(400, "Enter guidance under 32 KiB.", "invalid_guidance");
    }
    if (active.guidance) {
      // Native runs: queued for the next model-turn boundary, never injected
      // into an active provider call or tool.
      const submitted = active.guidance.submit(text, priority);
      if (!submitted.accepted) {
        if (submitted.reason === "full") {
          throw new RequestError(429, `At most ${GUIDANCE_LIMITS.pending} guidance messages can wait at once.`, "guidance_queue_full");
        }
        if (submitted.reason === "invalid") throw new RequestError(400, "Enter guidance under 32 KiB.", "invalid_guidance");
        throw new RequestError(409, "The run no longer accepts guidance.", "run_ended");
      }
      json(response, { steered: true, delivery: "queued", mode: priority, guidanceId: submitted.id, position: submitted.position });
      return true;
    }
    if (!await active.steer!(text.trim())) throw new RequestError(409, "The runtime no longer accepts input for this turn.", "run_ended");
    json(response, { steered: true, delivery: "immediate" });
    return true;
  }
  if (request.method === "POST" && pathname === "/api/steer/cancel") {
    const { id, guidanceId } = await bodyOf(request);
    const active = runs.get(id);
    if (!active) throw new RequestError(409, "This run has already ended.", "run_ended");
    if (!active.guidance) throw new RequestError(400, "This run has no queued guidance.", "steering_unsupported");
    if (typeof guidanceId !== "string") throw new RequestError(400, "Choose queued guidance to cancel.", "invalid_guidance");
    const outcome = active.guidance.cancel(guidanceId);
    if (outcome === "unknown") throw new RequestError(404, "This guidance was not found.", "guidance_not_found");
    if (outcome !== "cancelled") {
      throw new RequestError(409, outcome === "delivering" || outcome === "delivered"
        ? "This guidance was already delivered." : "This guidance can no longer be cancelled.", `guidance_${outcome}`);
    }
    json(response, { cancelled: true, guidanceId });
    return true;
  }
  if (pathname === "/api/preview" && request.method === "GET") {
    json(response, preview.status());
    return true;
  }
  if (pathname === "/api/preview/start" && request.method === "POST") {
    const input = await bodyOf(request);
    const projectId = typeof input.projectId === "string" ? input.projectId : selectedProjectId ?? "";
    const scope = await previewScope(projectId, input.session);
    try {
      const status = await preview.start(scope);
      const url = typeof input.path === "string" && input.path ? await preview.urlFor(scope, input.path) : undefined;
      json(response, { ...status, ...(url ? { url } : {}) });
    } catch (error) {
      if (error instanceof PreviewError) throw new RequestError(error.status, error.message, `preview_${error.code}`);
      throw error;
    }
    return true;
  }
  if (pathname === "/api/preview/stop" && request.method === "POST") {
    await stopPreview();
    json(response, preview.status());
    return true;
  }
  return false;
}

/** Runs a chat turn or a tool request and streams its events. The last route: any other request is a 404. */
export async function handleRunRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: RunRouteContext): Promise<void> {
  const { settings, host, penguinHome, detachGraceMs, pluginRegistry, runs, runPlugins, preview, artifactStore, memoryDrafts,
    subagentTranscripts, turnCheckpoints, orchestrators, secretVault, stdioMcpProxies, sessionGuard, sessionById, claimSession, projectState,
    chatContext, chatConfig, desktopOverrides, workbenchContext, trustFor, runFlags, serialGitWrite, memoryForProject, commandsFor,
    nativeCommand, inventoryFor, runtimeMcp, previewScope, broadcast, artifactEvent, draftEvent, notify } = ctx;
  const { pathname } = url;
  const regenerateRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/regenerate$/i);
  const isChatRun = pathname === "/api/run" || Boolean(regenerateRoute);
  if (request.method !== "POST" || !(isChatRun || pathname === "/api/tool" || pathname === "/api/tools")) {
    throw new RequestError(404, "Route not found.");
  }
  const input = await bodyOf(request);
  if (ctx.deleting) throw new RequestError(409, "Another operation is active in this desktop window.", "busy");
  let continueSession = Boolean(regenerateRoute) || input.continueSession === true;
  const requestedId = regenerateRoute?.[1] ?? input.session;
  const requestedSession = isChatRun && typeof requestedId === "string" ? await sessionById(requestedId) : undefined;
  const savedRuntime = requestedSession && runtimeLink(requestedSession.events);
  const previousRuntime = savedRuntime?.runtime ?? defaultRuntime.id;
  const runtime = runtimeFor(input.runtime ?? previousRuntime);
  if (!runtime || (!isChatRun && !runtime.features.localTools)) throw new RequestError(400, "Choose a supported chat runtime.");
  // A normal prompt to another runtime hands the chat off in the same turn
  // (src/desktop/RUN_TURNS_CONTRACT.md). Regenerate and continue cannot.
  const handoffFrom = requestedSession && runtime.id !== previousRuntime ? previousRuntime : undefined;
  if (handoffFrom && (pathname !== "/api/run" || continueSession)) {
    throw new RequestError(400, "Switch the active runtime segment before sending.");
  }
  if (!runtime.features.regenerate && (regenerateRoute || continueSession)) {
    throw new RequestError(400, "Send a follow-up to continue this runtime conversation.");
  }
  let regenerateAt: number | undefined;
  if (regenerateRoute) {
    if (!Number.isInteger(input.eventIndex) || Number(input.eventIndex) < (savedRuntime?.startEventIndex ?? 0) || !requestedSession || !isResponseAnchor(requestedSession.events[Number(input.eventIndex)])) {
      throw new RequestError(400, "Choose an assistant response to regenerate.");
    }
    regenerateAt = Number(input.eventIndex);
    if (!runtimeMessages(requestedSession.events, regenerateAt).some((message) => message.role === "user")) {
      throw new RequestError(400, "The selected response has no preceding user message to regenerate.");
    }
  }
  const { project, projectId, runWorkspace, runPrefs, savedPrefs } = chatContext(input.projectId, requestedSession);
  if (handoffFrom && runWorkspace !== requestedSession!.workspace) {
    throw new RequestError(400, "Restore the original workspace before switching.");
  }
  let mcpProbe: string | undefined;
  if (pathname === "/api/tools" && input.mcpServer !== undefined) {
    const config = await chatConfig(runWorkspace, runPrefs);
    if (typeof input.mcpServer !== "string" || !Object.hasOwn(config.mcpServers ?? {}, input.mcpServer) ||
        config.mcpServers?.[input.mcpServer].disabled) {
      throw new RequestError(400, "Choose an enabled MCP server to check.");
    }
    mcpProbe = input.mcpServer;
  }
  let savedChat = desktopChatSettings(requestedSession?.events ?? [], runPrefs);
  if (input.reasoning !== undefined && !isReasoningMode(input.reasoning)) {
    throw new RequestError(400, "Choose a supported reasoning effort.");
  }
  let prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  let command: { name: string; skillId?: string } | undefined;
  let commandArgs: string | undefined;
  let messageAttachments: SourceReference[] = [];
  let initialTool: ProviderToolCall | undefined;
  const resumedCommand = continueSession && requestedSession
    ? selectedSessionEvents(requestedSession.events, regenerateAt).reverse().find(({ event, eventIndex }) =>
      eventIndex >= (savedRuntime?.startEventIndex ?? 0) && event.type === "user")?.event.command?.name
    : undefined;
  let readOnlyCommand = resumedCommand === "plan" || resumedCommand === "review";
  if (isChatRun) {
    if ((input.prompt !== undefined && typeof input.prompt !== "string") ||
        (typeof input.prompt === "string" && Buffer.byteLength(input.prompt) > 48 * 1024)) {
      throw new RequestError(400, "Enter a prompt under 48 KiB.");
    }
    if (continueSession && (!requestedSession || prompt)) {
      throw new RequestError(400, "Continuing a saved message requires its session ID and an empty prompt.");
    }
    if (!continueSession) {
      const slash = parseSlashPrompt(prompt);
      if (slash && !runtime.features.commands) {
        if (slash.name !== "continue" || !requestedSession) throw new RequestError(400, "Use a regular message in this runtime.");
        prompt = slash.args || "Continue from where you left off.";
      } else if (slash) {
        const selectedCommand = (await commandsFor(runWorkspace, runPrefs)).find(({ name }) => name === slash.name);
        if (!selectedCommand) throw new RequestError(400, `Unknown or unavailable command: /${slash.name}.`);
        if (handoffFrom && (selectedCommand.kind === "continue" || (selectedCommand.kind === "native" && slash.name !== "subagent"))) {
          throw new RequestError(400, "Send a regular message to switch this chat to another runtime.", "handoff_unsupported");
        }
        command = { name: selectedCommand.name, skillId: selectedCommand.skillId };
        if (selectedCommand.kind === "continue") {
          const history = requestedSession && sessionHistory(runtimeMessages(requestedSession.events));
          if (!history || !history.some((message) => message.role === "user")) {
            throw new RequestError(400, "Choose a conversation with a user message to continue.");
          }
          const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
          continueSession = !slash.args && !hasAttachments && history.at(-1)?.role !== "assistant";
          prompt = slash.args || (continueSession ? "" : "Continue from where you left off.");
          const previous = selectedSessionEvents(requestedSession!.events).reverse().find(({ event, eventIndex }) =>
            eventIndex >= (savedRuntime?.startEventIndex ?? 0) && event.type === "user")?.event.command?.name;
          readOnlyCommand = previous === "plan" || previous === "review";
          if (readOnlyCommand) command.name = previous!;
        } else if (selectedCommand.kind === "plan" || selectedCommand.kind === "review") {
          readOnlyCommand = true;
          if (!slash.args && !requestedSession?.messages.some(({ role }) => role === "user")) {
            throw new RequestError(400, `Enter a task or scope after /${slash.name}.`);
          }
          prompt = selectedCommand.kind === "plan"
            ? `Prepare an implementation plan. Ask about essential ambiguities and list verification steps.\n\n${slash.args || "Plan the current task."}`
            : `Review the requested code for defects and regressions. Report actionable findings with file references.\n\n${slash.args || "Review the code discussed in this conversation."}`;
        } else if (selectedCommand.kind === "native") {
          if (slash.name === "subagent" && slash.args && slash.args !== "list") {
            const delegation = /^(\S+)\s+([\s\S]+)$/.exec(slash.args);
            if (!delegation) throw new RequestError(400, "Use /subagent <name> <task>.");
            const [, agent, task] = delegation;
            initialTool = { id: randomUUID(), name: "task", args: { agent, prompt: task } };
            prompt = `Delegate to ${agent} and summarize the result.\n\n${task}`;
          } else {
            // Commands are conversation-scoped or read-only.
            if (requestedSession) sessionGuard(requestedSession.id);
            else if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
            ctx.deleting = true;
            try {
              const data = await nativeCommand(slash.name, slash.args, requestedSession, runWorkspace, runPrefs, record(input.options ?? {}));
              response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
              response.end([
                { type: "command_result", data: { name: slash.name, ...data }, at: Date.now() },
                { type: "finished", data: { code: 0, stopped: false }, at: Date.now() },
              ].map((event) => JSON.stringify(event)).join("\n") + "\n");
            } finally { ctx.deleting = false; }
            return;
          }
        } else {
          if (slash.args) commandArgs = slash.args;
          prompt = slash.args || `Apply the ${selectedCommand.label} skill to the current conversation and workspace.`;
        }
      } else if (prompt.startsWith("//") && parseSlashPrompt(prompt.slice(1))) {
        prompt = prompt.slice(1);
      } else if (runtime.features.commands) {
        const mention = parsePluginMention(prompt);
        if (mention) {
          const available = await commandsFor(runWorkspace, runPrefs);
          const fromPlugin = available.filter((item) => item.pluginId?.toLowerCase() === mention.id);
          const pluginCommand = fromPlugin.find((item) => item.name === `${mention.id}:${mention.id}`)
            ?? fromPlugin.find((item) => item.name === mention.id)
            ?? (fromPlugin.length === 1 ? fromPlugin[0] : undefined);
          if (pluginCommand) {
            command = { name: pluginCommand.name, skillId: pluginCommand.skillId };
            if (mention.args) commandArgs = mention.args;
            prompt = mention.args || `Apply the ${pluginCommand.label} skill to the current conversation and workspace.`;
          }
        }
      }
    }
    if (!continueSession && input.attachments !== undefined) {
      messageAttachments = await normalizeSources(input.attachments, 16, 1024, true);
    }
    if (!continueSession && !prompt && !messageAttachments.length) throw new RequestError(400, "Enter a prompt or attach a file.");
    if (continueSession && !requestedSession?.messages.some((message) => message.role === "user")) {
      throw new RequestError(400, "Choose a conversation with a user message to continue.");
    }
    if (!continueSession && Buffer.byteLength(JSON.stringify({ type: "user", role: "user", content: prompt, command, attachments: messageAttachments })) > 64 * 1024 - 128) {
      throw new RequestError(400, "The prompt and attachments exceed the message size limit.");
    }
  }
  const config = await chatConfig(runWorkspace, runPrefs);
  const runSettings = readRuntimeSettings(config.agent, config.projectContext);
  const plugins = await pluginRegistry.list();
  const inventory = await inventoryFor(config, plugins, runWorkspace, runPrefs);
  // Delegates and shared MCP servers start later in the run, so every runtime's
  // capabilities are captured now: a change made meanwhile applies to the next run.
  const capabilitySnapshot = new Map(await Promise.all(Object.values(runtimes)
    .map(async (item) => [item.id, await inventory.activeIds(item)] as const)));
  const capabilitiesOf = (item: AgentRuntime) => capabilitySnapshot.get(item.id) ?? new Set<string>();
  const capabilityIds = capabilitiesOf(runtime);
  // A handoff starts the new segment from its own settings, like POST /api/sessions/:id/runtime.
  let planInput = input;
  let handoffSettings: ChatSettings | undefined;
  if (handoffFrom && requestedSession) {
    const preset = input.permissionPreset ?? chatSettings(requestedSession.events).permissionPreset ?? activePermissionPreset(runPrefs, config);
    handoffSettings = {};
    if (runtime.modelSource === "provider" && input.runtimeSelection !== undefined) {
      const { provider, model, effort } = record(input.runtimeSelection);
      const owner = provider ?? modelSelection(config, runPrefs).provider;
      if (typeof owner !== "string" || typeof model !== "string" || (effort !== undefined && !isReasoningMode(effort))) {
        throw new RequestError(400, "Choose a valid provider, model and reasoning effort.");
      }
      assertModelSelection(runPrefs, owner, model);
      handoffSettings.model = { provider: owner, model };
      if (isReasoningMode(effort)) handoffSettings.reasoning = effort;
    }
    planInput = { ...input, permissionPreset: preset, reasoning: handoffSettings.reasoning ?? input.reasoning };
    savedChat = { ...handoffSettings };
  }
  // Only the new segment's history belongs to a handoff turn.
  const history = requestedSession && !handoffFrom ? runtimeMessages(requestedSession.events, regenerateAt) : [];
  const attachments = [...new Map([
    ...(requestedSession?.attachments ?? []), ...history.flatMap((message) => message.attachments ?? []), ...messageAttachments,
  ].map((source) => [source.path, source])).values()];
  const { provider: namedProvider, model: namedModel } = record(input.options ?? {});
  if (isChatRun && !runPrefs.providers?.some(({ id, models }) => id === namedProvider && models.includes(String(namedModel)))) {
    assertModelEnabled(savedPrefs, namedProvider, namedModel);
  }
  // A model's own default mode is more specific than the configured one for all models; desktopTarget applies it.
  const planned = modelSelection(config, runPrefs,
    typeof namedProvider === "string" && namedProvider && typeof namedModel === "string" && namedModel
      ? { provider: namedProvider, model: namedModel } : savedChat.model,
    typeof namedProvider === "string" && namedProvider ? namedProvider : undefined,
    typeof namedModel === "string" && namedModel ? namedModel : undefined);
  const planConfig = desktopReasoningDefault(runPrefs.providers?.find(({ id }) => id === planned.provider), planned.model)
    ? { ...config, model: { ...config.model, reasoning: undefined } } : config;
  const { argv, providerTarget, selected, runReasoning, runtimeSelection, permissionPreset, policy, approval, persistModel } =
    await planRuntimeTurn({ runtime, input: planInput, config: planConfig, runPrefs, savedChat, requestedSession, runWorkspace,
      workspaceSelected: Boolean(project.workspace), penguinHome, sharedFlags: await runFlags(runWorkspace), attachments, readOnlyCommand, isChatRun,
      key: settings.preferences?.key });
  const handoffFullAccess = policy === "full-access" ||
    (permissionPreset !== undefined && resolveEffectiveAccess(permissionPreset, permissionFallback(runPrefs, config)).isFullAccess);
  if (handoffFrom && handoffFullAccess && (input.permissionPreset !== "full-access" || input.confirmFullAccess !== true)) {
    throw new RequestError(400, "Confirm Full Access for the new runtime or select a restricted preset.", "full_access_unconfirmed");
  }
  const runMemory = memoryForProject(project, runWorkspace);
  const names = new Set([...DEFAULT_SUBAGENTS, ...activePluginComponents(plugins.filter(({ id }) => capabilityIds.has(`plugin:${id}`))).agents].map(({ name }) => name));
  const agents = input.agents;
  if (agents !== undefined && (!Array.isArray(agents) || agents.some((name) => !names.has(name)))) {
    throw new RequestError(400, "Unknown helper agent.");
  }
  if (initialTool && (!names.has(String(initialTool.args.agent)) ||
      (Array.isArray(agents) && !agents.includes(initialTool.args.agent)))) {
    throw new RequestError(400, "Choose an available helper from /subagent.");
  }
  let tool: ProviderToolCall | undefined;
  if (isChatRun) {
    if (requestedId !== undefined && requestedId !== null) {
      if (typeof requestedId !== "string") throw new RequestError(400, "Invalid session.");
      argv?.push(`--session=${requestedId}`);
    }
  }
  if (pathname === "/api/tool") {
    if (typeof input.name !== "string" || !/^[a-z0-9_-]{1,160}$/i.test(input.name)) {
      throw new RequestError(400, "Choose a tool.");
    }
    tool = { name: input.name, args: record(input.args), id: randomUUID() };
  }
  if (ctx.deleting) throw new RequestError(409, "Another operation is active in this desktop window.", "busy");
  // Registers the run: per-conversation (409 session_busy), per-window (429
  // run_limit) and duplicate-submission (409 duplicate_request) checks.
  const active = runs.begin({ id: randomUUID(), kind: isChatRun ? "chat" : "tool", projectId,
    sessionId: requestedSession?.id, clientRequestId: input.clientRequestId });
  const { id, abort } = active;
  // Every event goes through the run's log: it numbers events (`seq`), keeps
  // a bounded copy for clients that reattach after losing this stream, and
  // writes to each attached stream. See GET /api/runs/:id/events.
  const log = active.events;
  const runSecrets: string[] = [];
  const scrubRunError = (text: string) => redactSecretsInString([...runSecrets].filter(Boolean)
    .sort((a, b) => b.length - a.length).reduce((current, secret) => current.replaceAll(secret, "[redacted]"), text));
  const send = (type: string, data?: unknown, stored?: unknown): number => {
    active.subagents.track(type, data);
    trackPhase(active, type, data);
    // Per-run token, context and cost figures for GET /api/runs (prices only from user configuration).
    if (type === "model_usage") {
      const providerProfileId = (data as { providerProfileId?: unknown } | undefined)?.providerProfileId;
      const profile = savedPrefs.providers?.find(({ id }) => id === providerProfileId);
      recordRunUsage(active, data, (provider, model) => desktopModelPrice(profile, model) ?? priceFor(config.cost?.prices, provider, model));
    }
    return log.push(type, data, stored === undefined ? data : stored);
  };
  let streaming = false;
  let detachTimer: NodeJS.Timeout | undefined;
  let originSink: ReturnType<typeof responseSink> | undefined;
  let onResponseClose: (() => void) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let release: (() => Promise<void>) | undefined;
  let terminal!: RuntimeTerminal;
  let browser: DesktopBrowserHost | undefined;
  let guidance: GuidanceQueue | undefined;
  let orchestrator: RunOrchestrator | undefined;
  let revokeOrchestrator: (() => void) | undefined;
  let closeDelegateMcp: (() => Promise<void>) | undefined;
  let cleanupStdioProxies: (() => Promise<void>) | undefined;
  try {
    runPlugins.set(id, new Set([...capabilityIds].filter((item) => item.startsWith("plugin:")).map((item) => item.slice(7))));
    // Only native /api/run turns persist paused progress and poll pauseRequested.
    active.canPause = Boolean(pathname === "/api/run" && runtime.id === defaultRuntime.id);
    // Labels come from the chat title or the prompt and are listed and notified: never with a credential.
    active.info = { runtime: runtime.id, label: redactedLabel(requestedSession?.title || prompt || null, 120) };
    log.onSubscribers = (count) => {
      if (count > 0) {
        clearTimeout(detachTimer);
        detachTimer = undefined;
        active.detachedAt = undefined;
        active.abortAt = undefined;
        return;
      }
      if (log.closed || abort.signal.aborted) return;
      // Before `started` no client knows the run ID, so it cannot reattach.
      if (!streaming || detachGraceMs === 0) { abort.abort(); return; }
      active.detachedAt = Date.now();
      active.abortAt = active.detachedAt + detachGraceMs;
      clearTimeout(detachTimer);
      detachTimer = setTimeout(() => { if (!log.subscribers && !log.closed) abort.abort(); }, detachGraceMs);
      detachTimer.unref?.();
    };
    originSink = responseSink(response);
    log.attach(originSink, 0, () => []);
    onResponseClose = () => log.detach(originSink!);
    response.on("close", onResponseClose);
    // Only native chat runs may drive the workbench browser. A BrowserPool gives
    // each concurrent run its own slot (BROWSER_BUSY_REASON once every slot
    // belongs to a running conversation); a single browser serves one run at a
    // time, and the first run that receives it keeps it until it ends.
    const browserBinding = isChatRun && runtime.id === defaultRuntime.id ? settings.browser?.() : undefined;
    let browserReason = !isChatRun ? "Tool requests do not use the workbench browser."
      : browserUnavailableReason(runtime, Boolean(browserBinding));
    const browserLabel = requestedSession?.title || prompt;
    const browserOptions: BrowserBindOptions = {
      preview: { urlFor: async (file) => {
        try { return await preview.urlFor(await previewScope(projectId, requestedSession?.id), file); }
        catch (error) {
          if (error instanceof RequestError) throw new Error(error.message);
          throw error;
        }
      } },
      // Screenshots are refused once the window shows another project.
      isCurrent: () => projectState().selectedProjectId === projectId,
    };
    if (browserBinding && !browserReason) {
      if (browserBinding.concurrent === true) {
        browser = browserBinding.bind(id, { ...browserOptions, sessionId: active.sessionId ?? null, projectId, label: browserLabel });
        if (!browser) browserReason = BROWSER_BUSY_REASON;
      } else if (ctx.browserOwner && runs.get(ctx.browserOwner)) browserReason = BROWSER_BUSY_REASON;
      else {
        ctx.browserOwner = id;
        browser = browserBinding.bind(id, browserOptions);
      }
    }
    // Native chat runs accept queued guidance; regenerated responses do not.
    guidance = pathname === "/api/run" && runtime.steeringMode === "queued" ? new GuidanceQueue({
      onUpdate: (update) => {
        trackGuidance(active, update);
        send("guidance", guidanceEvent(update));
      },
    }) : undefined;
    const guidanceEvent = (update: GuidanceUpdate) => {
      const sessionId = active.sessionId;
      if (update.status !== "delivered" || update.turn === undefined) return update;
      return { ...update, responseId: `${id}:${update.turn}`,
        ...(sessionId && update.eventIndex !== undefined ? { messageId: `${sessionId}:${update.eventIndex}`, turnId: `${sessionId}:${update.eventIndex}` } : {}) };
    };
    if (guidance) active.guidance = guidance;
    let runSession = requestedSession;
    // Penguin delegates of an external lead use this run's local Penguin MCP
    // servers. They connect once, on the first delegation, and close with the run.
    const delegateMcp = delegateMcpLoader<McpManager>(abort.signal);
    const ensureDelegateMcp = (security: NativeChildSecurity) => delegateMcp.ensure(async () => {
      const prepared = await runtimeMcp(defaultRuntime, capabilitiesOf(defaultRuntime), runWorkspace, config.mcpServers,
        (name) => send("log", `MCP unavailable: ${name}. Its saved credential could not be unlocked.`));
      runSecrets.push(...prepared.secrets);
      orchestrator?.addSecrets(prepared.secrets);
      const defs: Record<string, McpServerDef> = Object.fromEntries(Object.entries(prepared.local ?? {})
        .map(([name, entry]) => [name, { ...entry, name }]));
      if (!Object.values(defs).some((entry) => !entry.disabled) || abort.signal.aborted) return { secrets: prepared.secrets };
      const manager = new McpManager();
      try {
        const result = await manager.connectAll(defs, { env: security.sandboxManager.sanitizeEnv(process.env),
          sandbox: security.sandboxManager, signal: abort.signal });
        if (!abort.signal.aborted) {
          for (const failure of result.errors) send("log", scrubRunError(`MCP unavailable: ${failure.server}: ${failure.error}`));
        }
      } catch (error) {
        await manager.closeAll().catch(() => undefined);
        throw error;
      }
      return { manager, secrets: prepared.secrets };
    });
    closeDelegateMcp = () => delegateMcp.close();
    const nativeSecurity = async (): Promise<NativeChildSecurity> => {
      // Delegates follow the hook switches captured with this run, like a Penguin lead.
      const switches = capabilitiesOf(defaultRuntime);
      const security = await policySecurity(policy, { ...config, hooks: config.hooks?.filter((hook) => switches.has(hookId(hook))) }, runWorkspace, penguinHome, process.env, { approval });
      if (runtime.id === defaultRuntime.id || delegateMcp.closed ||
          !security.sandboxManager.permitsExternalMcp()) return security;
      const loaded = await ensureDelegateMcp(security);
      return { ...security, ...(loaded.manager ? { mcpManager: loaded.manager } : {}), secrets: loaded.secrets };
    };
    /**
     * Shared local (stdio) MCP servers for a shared-https runtime, served
     * through this run's loopback proxy slots. `proxiedStdio` comes from the
     * desktop's own servers (runPrefs.mcp), never from repository configuration,
     * after the capability, opt-in and credential checks of prepareRuntimeMcp.
     * The servers start inside a sandbox built from this run's policy, and only
     * when that sandbox allows external MCP. `cleanup` revokes every slot.
     */
    const proxyStdioMcp = async (target: AgentRuntime, proxiedStdio: NonNullable<PenguinConfig["mcpServers"]>,
      secrets: readonly string[], signal: AbortSignal, notice: (text: string) => void) => {
      const servers: RuntimeMcpHttpServer[] = [];
      const tokens: string[] = [];
      const registrations: StdioMcpProxyRegistration[] = [];
      const cleanup = async () => { await Promise.all(registrations.splice(0).map((item) => item.revoke())); };
      const entries = Object.entries(proxiedStdio).filter(([name, server]) => target.mcp === "shared-https" &&
        !isReservedOrchestratorName(name) && !server.disabled && (mcpShareRuntimes(server) as string[]).includes(target.id));
      if (!entries.length || signal.aborted) return { servers, secrets: tokens, cleanup };
      const runSandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, policy === "read-only",
        policy === "full-access" ? "off" : "workspace-write");
      if (!runSandbox.permitsExternalMcp()) {
        notice(`Local MCP servers were not shared with ${target.label}: this run's sandbox does not allow external MCP servers.`);
        return { servers, secrets: tokens, cleanup };
      }
      if (entries.length > MAX_PROXIED_STDIO_PER_RUN) {
        notice(`Only the first ${MAX_PROXIED_STDIO_PER_RUN} shared local MCP servers are available to ${target.label} in this run.`);
      }
      try {
        for (const [name, server] of entries.slice(0, MAX_PROXIED_STDIO_PER_RUN)) {
          const registration = stdioMcpProxies.register({ name, server: { ...server, name }, sandbox: runSandbox, secrets, signal });
          registrations.push(registration);
          tokens.push(registration.token, `Bearer ${registration.token}`);
          servers.push({ type: "http", name, url: `http://${host}${registration.path}`,
            headers: [{ name: "Authorization", value: `Bearer ${registration.token}` }] });
        }
      } catch (error) {
        await cleanup();
        throw error;
      }
      return { servers, secrets: tokens, cleanup };
    };
    // "Allow for this run" approvals: in memory, for this run only.
    const approvalCache = createRunApprovalCache();
    if (requestedSession) {
      release = await claimSession(requestedSession.id, id);
      const current = await sessionById(requestedSession.id);
      const latest = runtimeLink(current.events);
      if (latest?.runtime !== savedRuntime?.runtime || latest?.startEventIndex !== savedRuntime?.startEventIndex || latest?.threadId !== savedRuntime?.threadId) {
        throw new RequestError(409, "The active runtime changed. Reload this chat.");
      }
      // The handoff is built from, and appended to, the transcript as of the lease.
      if (handoffFrom) runSession = current;
    }
    // The run was accepted: its pasted images can no longer be discarded.
    await markPastedImagesUsed(attachments.map((source) => source.path));
    if (response.destroyed) return;
    response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
    streaming = true;
    // A heartbeat (not numbered, not replayed) lets clients detect a dead stream and reattach.
    heartbeat = setInterval(() => log.broadcast("ping", { id, seq: log.lastSeq }), RUN_LIMITS.pingMs);
    heartbeat.unref?.();
    const startedData = { id, sessionId: active.sessionId ?? null, projectId: projectId ?? null, kind: active.kind,
      command, regenerateAt, runtime: runtime.id, permissionPreset, policy,
      handoff: handoffFrom ? { from: handoffFrom, to: runtime.id } : null,
      browser: { available: Boolean(browser), reason: browser ? null : browserReason },
      guidance: { mode: guidance ? "queued" : runtime.steeringMode === "immediate" ? "immediate" : null,
        maxPending: guidance ? GUIDANCE_LIMITS.pending : undefined },
      canPause: Boolean(active.canPause),
      model: runtime.id === defaultRuntime.id
        ? providerTarget ? { provider: providerTarget.profileId ?? providerTarget.id, model: providerTarget.model ?? null,
          label: selected?.label ?? null } : selected ? { label: selected.label ?? null } : null
        : runtimeSelection?.model ? { model: runtimeSelection.model } : null,
      reasoning: runtime.id === defaultRuntime.id ? runReasoning?.effective ?? null : runtimeSelection?.effort ?? null,
      // How long the run continues without a stream before it stops (0: never detaches).
      detachGraceMs };
    active.info = { ...active.info, started: startedData, model: startedData.model, reasoning: startedData.reasoning ?? null,
      permissionPreset: permissionPreset ?? null, policy: policy ?? null };
    send("started", startedData);
    if (guidance) send("steer_ready", { id, mode: "queued" });
    let accepting = true;
    let queue = Promise.resolve();
    const interact = (request: ToolApprovalRequest): Promise<InteractionResponse> => {
      // A batch is every request queued while earlier ones are open: the UI shows "n of m".
      if (active.batch.total === active.batch.done) active.batch = { total: 0, done: 0 };
      active.batch.total++;
      const { scope, ...publicRequest } = request;
      const [, asker, subagentId] = /^(delegate|subagent):(.+)$/s.exec(typeof scope === "string" ? scope : "") ?? [];
      const requester = asker as "delegate" | "subagent" | undefined;
      // A helper waits from the moment it asks, also behind another open request.
      const waiting = (change: 1 | -1) => {
        const status = subagentId && active.subagents.approval(subagentId, change);
        if (status) send("agent_status", { id: subagentId, status });
      };
      waiting(1);
      const pending = queue.then(() => new Promise<InteractionResponse>((resolve) => {
        if (!accepting || abort.signal.aborted || (subagentId && active.subagents.controls.isStopping(subagentId))) {
          active.batch.done++;
          return resolve({ allow: false });
        }
        const approvalId = randomUUID();
        const createdAt = Date.now();
        const expiresAt = createdAt + RUN_LIMITS.approvalTimeoutMs;
        const deny = () => decide({ allow: false }, "aborted");
        const timeout = setTimeout(() => decide({ allow: false }, "expired"), RUN_LIMITS.approvalTimeoutMs);
        function decide(reply: InteractionResponse, reason?: "expired" | "aborted", detail?: ApprovalDecisionDetail) {
          clearTimeout(timeout);
          abort.signal.removeEventListener("abort", deny);
          active.approvals.delete(approvalId);
          active.pending.delete(approvalId);
          active.batch.done++;
          send("approval_closed", { id: approvalId, allow: reply.allow, reason,
            ...(detail?.instruction ? { instruction: detail.instruction } : {}) });
          resolve(reply);
        }
        active.approvals.set(approvalId, (reply, detail) => decide(reply, undefined, detail));
        abort.signal.addEventListener("abort", deny, { once: true });
        // The server keeps (and re-delivers) only a redacted copy: secrets, the
        // run's own credentials and every environment or header value are removed.
        const requestKind = (publicRequest as { kind?: unknown }).kind;
        const kind: ApprovalKind = requestKind === "input" || requestKind === "elicitation" || requestKind === "permission"
          ? requestKind : "tool";
        // Tool and reason are bounded like args; every cut is marked so the UI can say so.
        const tool = boundedApprovalText(scrubRunError(String(publicRequest.tool ?? "")), APPROVAL_TEXT_LIMITS.tool);
        const reason = boundedApprovalText(scrubRunError(String(publicRequest.reason ?? "")), APPROVAL_TEXT_LIMITS.reason);
        const redactedArgs = redactPayloadDetailed(publicRequest.args ?? {}, runSecrets);
        const args = redactedArgs.value as Record<string, unknown>;
        // Other request fields (questions, options, schemas) are redacted and bounded the same way.
        const { tool: _tool, reason: _reason, args: _args, ...extraFields } = publicRequest;
        const redactedExtra = redactPayloadDetailed(extraFields, runSecrets);
        const extra = (redactedExtra.value && typeof redactedExtra.value === "object" && !Array.isArray(redactedExtra.value)
          ? redactedExtra.value : {}) as Record<string, unknown>;
        const truncated = tool.truncated || reason.truncated || redactedArgs.truncated || redactedExtra.truncated;
        const summary = approvalSummary({ tool: tool.text, reason: reason.text, args });
        // Structured risk (level, action, command and cwd, paths, diff stat): strings from the redacted args only;
        // the raw args feed line counts, rule signals and `hidden-content` (signal codes only, never raw text).
        let risk: PendingApproval["risk"];
        try { risk = approvalRisk({ kind, tool: tool.text, args, rawArgs: publicRequest.args, workspace: runWorkspace, truncated }); }
        catch { risk = undefined; }
        const meta = { sessionId: active.sessionId ?? null, projectId: projectId ?? null, createdAt, expiresAt,
          batchIndex: active.batch.done + 1, batchCount: active.batch.total };
        const stored = { ...extra, id: approvalId, runId: id, tool: tool.text, reason: reason.text, args, ...meta, kind, summary,
          ...(risk ? { risk } : {}), ...(requester ? { requester, subagentId } : {}), redacted: true, ...(truncated ? { truncated: true } : {}) };
        const eventSeq = send("approval", { id: approvalId, runId: id, ...publicRequest, ...meta, summary, ...(risk ? { risk } : {}),
          ...(requester ? { requester, subagentId } : {}) }, stored);
        const record: PendingApproval = { id: approvalId, runId: id, sessionId: meta.sessionId, projectId: meta.projectId, kind,
          tool: tool.text, reason: reason.text, summary, args, ...(truncated ? { truncated: true } : {}), ...(risk ? { risk } : {}),
          ...(typeof publicRequest.turn === "number" ? { turn: publicRequest.turn } : {}),
          ...(typeof publicRequest.callId === "string" ? { callId: publicRequest.callId } : {}),
          canRemember: Boolean(publicRequest.canRemember), createdAt, expiresAt, batchIndex: meta.batchIndex,
          batchCount: meta.batchCount, eventSeq, ...(requester ? { requester, subagentId } : {}), redacted: true };
        active.pending.set(approvalId, record);
        notify({ kind: "approval", runId: id, sessionId: meta.sessionId, projectId: meta.projectId,
          title: kind === "input" || kind === "elicitation" ? "Input needed" : "Approval needed",
          body: `${requestedSession?.title ? `${redactedLabel(requestedSession.title, 100)}: ` : ""}${kind === "input" || kind === "elicitation"
            ? "a question is waiting for your answer." : "a request is waiting for your approval."}` });
      }));
      queue = pending.then(() => waiting(-1));
      return pending;
    };
    const approve = async (request: ToolApprovalRequest): Promise<boolean> => {
      // An always-ask tool is never answered from the cache and cannot be remembered.
      const key = request.always ? undefined : approvalCache.key(request);
      if (key && approvalCache.has(key)) return true;
      const reply = await interact({ ...request, canRemember: Boolean(key) });
      if (reply.allow && reply.remember && key) approvalCache.remember(key);
      return reply.allow;
    };
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, false, "workspace-write");
    const canEdit = async (file: string) => {
      try {
        const target = await resolveAllowedToolPath(runWorkspace, file, (item) => sandbox.isToolPathDenied(item));
        sandbox.validateWritePath(target);
        return true;
      } catch { return false; }
    };
    // Secrets the user enters for this chat (request_secret, src/desktop/secret-vault.ts). They are kept
    // under the run until the conversation has an ID. Every form of a value joins the run's scrub lists.
    const secretRunKey = `run:${id}`;
    const secretChat = () => {
      if (!active.sessionId) return secretRunKey;
      secretVault.move(secretRunKey, active.sessionId);
      return active.sessionId;
    };
    const registerSecretValues = (values: readonly string[]) => {
      const forms = values.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
      runSecrets.push(...forms);
      orchestrator?.addSecrets(forms);
    };
    registerSecretValues(secretVault.values(secretChat()));
    const chatSecrets: ChatSecrets | undefined = isChatRun ? {
      async request(args, signal) {
        const reason = typeof args.reason === "string" ? args.reason.replace(/\s+/g, " ").trim() : "";
        if (!reason || reason.length > SECRET_LIMITS.reasonChars) {
          throw new Error(`request_secret: give a reason of up to ${SECRET_LIMITS.reasonChars} characters.`);
        }
        const items = Array.isArray(args.secrets) ? args.secrets : [];
        if (!items.length || items.length > SECRET_LIMITS.perRequest) {
          throw new Error(`request_secret: ask for 1 to ${SECRET_LIMITS.perRequest} secrets.`);
        }
        const wanted = new Map<string, string>();
        for (const item of items) {
          const { name, label } = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
          if (!isSecretName(name)) {
            throw new Error("request_secret: each name must be an environment variable name in capital letters, digits and underscores, such as GEMINI_API_KEY.");
          }
          const text = typeof label === "string" ? label.replace(/\s+/g, " ").trim() : "";
          if (!text || text.length > SECRET_LIMITS.labelChars) {
            throw new Error(`request_secret: each label must have 1 to ${SECRET_LIMITS.labelChars} characters.`);
          }
          wanted.set(name, text);
        }
        if (new Set([...secretVault.names(secretChat()), ...wanted.keys()]).size > SECRET_LIMITS.perChat) {
          throw new Error(`request_secret: a chat can hold at most ${SECRET_LIMITS.perChat} secrets.`);
        }
        // The form shows the agent's reason and labels only. Answers go to the vault, never to the stored request.
        const reply = await interact({ kind: "input", form: "secrets", tool: "Secrets for this chat", turn: 1,
          reason: `${reason} The agent gets only the names. The values stay in memory for this chat until Code Penguin quits.`,
          args: { questions: [...wanted].map(([name, text]) => ({ id: name, header: name, isSecret: true,
            // Always show the real name, but not twice when the agent's label already has it.
            question: new RegExp(`\\b${name}\\b`).test(text) ? text : `${text} (${name})` })) },
        } as ToolApprovalRequest);
        signal?.throwIfAborted();
        if (!reply.allow) {
          return { declined: true, note: "The user declined. Do not ask for these secrets in the chat; continue without them or explain what is missing." };
        }
        const values: Record<string, string> = {};
        for (const name of wanted.keys()) {
          const value = reply.answers?.[name]?.[0];
          const problem = secretValueError(value);
          if (problem) throw new Error(`request_secret: ${problem}`);
          values[name] = value!;
        }
        secretVault.store(secretChat(), values);
        registerSecretValues(Object.values(values));
        return { stored: [...wanted.keys()],
          note: "Pass these names in the secrets argument of the shell or bash tool; each becomes an environment variable for that command only." };
      },
      environment: (names) => secretVault.environment(secretChat(), names),
      scrub: (value) => scrubSecretValue(value, secretVault.values(secretChat())),
    } : undefined;
    // Claude Code and OpenCode have no working OS sandbox of their own here, and Antigravity asks for
    // every command: in a chat and in its delegates their shell is replaced by Penguin's, which runs
    // in the same sandbox as a Penguin run. Without a fully enforced sandbox they keep their own
    // shell, which asks for every command.
    const penguinShellFor = async (runtimeId: string, approveShell: ExternalShell["approve"]): Promise<ExternalShell | undefined> => {
      if (!PENGUIN_SHELL_RUNTIMES.has(runtimeId) || policy === "full-access") return undefined;
      const shellSandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, policy === "read-only", "workspace-write");
      // A workspace a Penguin run could not use (such as the home folder) keeps the runtime's own shell too.
      if (shellSandbox.enforcement().status !== "full" ||
        !await shellSandbox.validateWorkspace().then(() => true, () => false)) return undefined;
      return { workspace: runWorkspace, sandbox: shellSandbox, approve: approveShell,
        ...(chatSecrets ? { secretEnvironment: chatSecrets.environment } : {}),
        // The explicit presets never prompt: the sandbox is the boundary (resolvePermissionPreset).
        prompts: permissionPreset !== "read-only" && permissionPreset !== "workspace-write" && approval !== "bypass" };
    };
    const shellPermissions = () => new PermissionEngine((config.permissions?.rules ?? []) as PermissionRule[],
      config.permissions?.default ?? "ask", process.env);
    // Cross-runtime delegation (src/desktop/orchestrator.ts): chat runs only,
    // one level deep. Delegates inherit this run's policy and approvals.
    if (isChatRun) {
      const externals = project.workspace ? Object.fromEntries(EXTERNAL_RUNTIME_IDS.map((runtimeId) => [runtimeId, runtimes[runtimeId]])) : {};
      const parentModel = runtime.id === defaultRuntime.id
        ? providerTarget?.profileId ? { provider: providerTarget.profileId, model: providerTarget.model }
          : (({ provider, model }) => ({ provider, model }))(modelSelection(config, runPrefs, savedChat.model ?? undefined))
        : { model: runtimeSelection?.model };
      orchestrator = createRunOrchestrator({
        parent: { runtime: runtime.id, ...parentModel,
          effort: runtime.id === defaultRuntime.id ? runReasoning?.effective : runtimeSelection?.effort },
        policy, workspace: runWorkspace, signal: abort.signal, sessionId: () => active.sessionId,
        transcripts: subagentTranscripts, canEdit, interact, approve,
        nativeProviders: async () => groupNativeProviders(providerModels(config, runPrefs), runPrefs.providers ?? []),
        nativeTarget: (provider, model) => {
          const profile = runPrefs.providers?.find((item) => item.id === provider);
          if (profile) return profile.models.includes(model) ? desktopTarget(profile, model, settings.preferences?.key) : undefined;
          if (modelSelection(config, runPrefs).provider !== provider) return undefined;
          return configuredTarget(config.model?.provider === provider ? { ...config.model, name: model, model }
            : { provider, name: model, model });
        },
        agents: [...DEFAULT_SUBAGENTS, ...activePluginComponents(plugins.filter(({ id }) => capabilityIds.has(`plugin:${id}`))).agents]
          .filter(({ name }) => !Array.isArray(agents) || agents.includes(name)),
        runtimes: externals,
        installed: async (item) => !item.command || Boolean(await runtimeExecutable(item.command, item.searchDirectories)),
        sharedMcp: async (item, signal) => {
          const shared = await runtimeMcp(item, capabilitiesOf(item), runWorkspace, runPrefs.mcp, () => undefined);
          runSecrets.push(...shared.secrets);
          orchestrator?.addSecrets(shared.secrets);
          const proxied = await proxyStdioMcp(item, shared.proxiedStdio, shared.secrets, signal, (text) => send("log", text));
          runSecrets.push(...proxied.secrets);
          orchestrator?.addSecrets(proxied.secrets);
          return { servers: [...shared.shared, ...proxied.servers], secrets: [...shared.secrets, ...proxied.secrets],
            cleanup: proxied.cleanup };
        },
        // A delegate's shell is served on its own token, without delegation (OrchestratorEndpoint).
        penguinShell: async (item, signal, approveDelegate) => {
          const shell = await penguinShellFor(item.id, approveDelegate);
          if (!shell) return undefined;
          const registration = orchestrators.register({ tools: externalShellTools(shell, shellPermissions(), signal),
            addSecrets: (secrets) => orchestrator?.addSecrets(secrets), scrub: (value) => orchestrator?.scrub(value) ?? value }, signal);
          runSecrets.push(registration.token, `Bearer ${registration.token}`);
          return { revoke: registration.revoke, mcp: { name: ORCHESTRATOR_MCP_NAME, url: `http://${host}${ORCHESTRATOR_MCP_PATH}`,
            token: registration.token, toolNames: [SHELL_TOOL_SPEC.name] } };
        },
        nativeSecurity, controls: active.subagents.controls,
        maxConcurrent: runSettings.agent.maxConcurrentDelegates,
        // The run delivers background results to the lead and waits for them before it ends. A regenerated answer
        // has no turn to receive them in, so its delegates finish before the call returns.
        background: regenerateAt === undefined,
        context: { agentSettings: runSettings.agent, projectContext: runSettings.project, penguinHome },
      });
      // Secrets entered in earlier runs of this chat are scrubbed from delegate output too.
      orchestrator.addSecrets(secretVault.values(secretChat()).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]));
    }
    const publishArtifact = (action: "created" | "updated", artifact: Artifact, toolCallId: string | null) => {
      const { content, ...meta } = artifact;
      send("artifact", { action, runId: id, sessionId: artifact.sessionId, toolCallId, artifact: meta, content });
      broadcast(projectId, artifactEvent(artifact.sessionId, action, artifact));
    };
    // Chat runs may create artifacts and propose memory drafts. Both land in
    // application storage; only the user can accept a draft.
    const toolBinding: DesktopToolBinding = {
      runId: id, projectId, memoryWorkspace: project.workspace, sessionId: () => active.sessionId,
      artifacts: artifactStore, drafts: memoryDrafts, scrub: scrubRunError, ...(chatSecrets ? { secrets: chatSecrets } : {}),
      conversations: () => ({ workspace: runWorkspace, conversations: { penguinHome, projectId, sessionId: active.sessionId } }),
      onArtifact: publishArtifact,
      onDraft: (draft, duplicate, toolCallId) => {
        send("memory_draft", { action: "proposed", runId: id, sessionId: active.sessionId ?? null, projectId, toolCallId, duplicate,
          draft: draftView(draft, project.workspace) });
        if (!duplicate) broadcast(projectId, draftEvent("proposed", draft));
      },
    };
    // ask_user: the questions card, which never counts as an approval and asks in every mode.
    const askUser = async (args: Record<string, unknown>, signal?: AbortSignal) => {
      const fail = (message: string): never => { throw new Error(`ask_user: ${message}`); };
      const text = (value: unknown, limit: number, what: string, required = true) => {
        const clean = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
        if ((required && !clean) || clean.length > limit) fail(`${what} must have ${required ? 1 : 0} to ${limit} characters.`);
        return clean;
      };
      const items = Array.isArray(args.questions) ? args.questions : [];
      if (!items.length || items.length > ASK_USER_LIMITS.questions) fail(`ask 1 to ${ASK_USER_LIMITS.questions} questions.`);
      const questions = items.map((item, index) => {
        const question = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const options = Array.isArray(question.options) ? question.options : [];
        if (options.length < 2 || options.length > ASK_USER_LIMITS.options) fail(`give each question 2 to ${ASK_USER_LIMITS.options} options.`);
        return {
          id: `q${index + 1}`,
          header: text(question.header, ASK_USER_LIMITS.header, "header"),
          question: text(question.question, ASK_USER_LIMITS.question, "question"),
          options: options.map((option) => {
            const { label, description } = (option && typeof option === "object" ? option : {}) as Record<string, unknown>;
            const detail = text(description, ASK_USER_LIMITS.description, "an option description", false);
            return { label: text(label, ASK_USER_LIMITS.label, "an option label"), ...(detail ? { description: detail } : {}) };
          }),
          multiSelect: question.multiSelect === true,
          isOther: true,
        };
      });
      const reason = text(args.reason, ASK_USER_LIMITS.reason, "reason", false) || "The agent has a question.";
      const reply = await interact({ kind: "input", form: "questions", tool: "Question", turn: 1, reason, canRemember: false,
        args: { questions } } as ToolApprovalRequest);
      signal?.throwIfAborted();
      if (!reply.allow) return { skipped: true, note: "The user skipped these questions. Continue with your best judgment, or say what you still need." };
      return { answers: questions.map(({ id, header, question, multiSelect }) => {
        const given = (reply.answers?.[id] ?? []).filter((value): value is string => typeof value === "string")
          .map((value) => value.trim().slice(0, 2000)).filter(Boolean);
        return { header, question, answers: multiSelect ? given.slice(0, ASK_USER_LIMITS.options + 1) : given.slice(0, 1) };
      }) };
    };
    // Git for Penguin's own agent, in this run's folder; consequential steps ask through the loop (confirm).
    const agentGit: AgentGit | undefined = project.workspace ? (() => {
      const gitScope = async (): Promise<GitWriteScope> => {
        const { scope } = await workbenchContext(projectId, false, active.sessionId);
        const [current, run] = await Promise.all([realpath(scope.workspace).catch(() => scope.workspace), realpath(runWorkspace).catch(() => runWorkspace)]);
        if (current !== run) throw new WorkbenchError(409, "workspace_changed", "This chat's folder changed during the run. Send a new message to continue there.");
        return { ...scope, trusted: await trustFor(scope.workspace) };
      };
      const declined = (what: string) => ({ done: false, note: `The user declined this ${what}. Do not retry it unless they ask.` });
      return {
        async commit(args, { signal, confirm }) {
          const message = typeof args.message === "string" ? args.message.trim() : "";
          if (!message) throw new WorkbenchError(400, "invalid_parameter", "Write a commit message.", { parameter: "message" });
          const paths = args.paths === undefined ? undefined : args.paths;
          const scope = await gitScope();
          const preview = await gitCommitPreview(scope, { paths }, signal);
          if (!preview.stat.files) throw new WorkbenchError(409, "nothing_to_commit", "Nothing to commit: pass the changed files in paths, or stage them first.");
          if (!await confirm?.({ reason: "Commit these changes?", args: { message, branch: preview.branch, files: preview.files, stat: preview.stat } })) {
            return declined("commit");
          }
          return serialGitWrite(scope.workspace, async () => {
            // The user approved these files: refuse when they changed while the card was open.
            const now = await gitCommitPreview(scope, { paths }, signal);
            if (JSON.stringify(now) !== JSON.stringify(preview)) {
              throw new WorkbenchError(409, "preview_changed", "The changes moved while the approval was open. Call git_commit again.");
            }
            if (paths !== undefined) await gitStage(scope, { paths }, signal);
            return gitCommit(scope, { message }, signal);
          });
        },
        async push(_args, { signal, confirm }) {
          const scope = await gitScope();
          const { preview } = await gitPush(scope, {}, signal) as { preview: { remote: string; url: string; branch: string; remoteBranch: string;
            setsUpstream: boolean; sha: string; ahead: number; behind: number; commits: unknown[] } };
          if (!preview.ahead && !preview.setsUpstream) return { pushed: false, note: "The remote already has every commit of this branch." };
          const { sha, ...shown } = preview;
          if (!await confirm?.({ always: true, reason: "Push this branch? This sends your commits to the remote.", args: shown })) return declined("push");
          return serialGitWrite(scope.workspace, () => gitPush(scope, { confirm: true, sha, remote: preview.remote, remoteBranch: preview.remoteBranch }, signal));
        },
        async pullRequest(args, { signal, confirm }) {
          const scope = await gitScope();
          const input = { title: args.title, body: args.body, base: args.base };
          const { preview } = await gitPullRequest(scope, input, signal) as { preview: { via: string; base: string; head: string; sha: string;
            title: string; body: string; needsPush: boolean; commits: number; compareUrl?: string } };
          if (preview.needsPush) throw new WorkbenchError(409, "push_first", "Push this branch first (git_push), then open the pull request.");
          const { sha, needsPush: _needsPush, ...shown } = preview;
          if (!await confirm?.({ always: true, reason: "Open this pull request?", args: shown })) return declined("pull request");
          return serialGitWrite(scope.workspace, () => gitPullRequest(scope,
            { confirm: true, sha, title: preview.title, body: preview.body, base: preview.base, via: preview.via }, signal));
        },
      } satisfies AgentGit;
    })() : undefined;
    const hostTools = isChatRun && runtime.id === defaultRuntime.id
      ? desktopTools({ ...toolBinding, orchestrator, ask: askUser, ...(agentGit ? { git: agentGit } : {}) }) : undefined;
    if (orchestrator && runtime.id !== defaultRuntime.id) {
      orchestrator.attachTools?.(externalDesktopTools(toolBinding, shellPermissions(), abort.signal,
        await penguinShellFor(runtime.id, approve)));
    }
    // Vendor runtimes that reach tools over MCP get a loopback server with a
    // bearer token for this run only; Codex receives dynamic tools instead.
    let orchestratorMcp: RuntimeOrchestratorMcp | undefined;
    if (orchestrator && (runtime.id === "antigravity" || runtime.id === "opencode" || runtime.id === "claude")) {
      const registration = orchestrators.register(orchestrator, abort.signal);
      revokeOrchestrator = registration.revoke;
      runSecrets.push(registration.token, `Bearer ${registration.token}`);
      orchestratorMcp = { name: ORCHESTRATOR_MCP_NAME, url: `http://${host}${ORCHESTRATOR_MCP_PATH}`, token: registration.token,
        toolNames: [...ORCHESTRATOR_TOOL_NAMES, ...(orchestrator.tools?.specs.map(({ name }) => name) ?? [])] };
    }
    // Prices saved on the models this run may use, for the cost stored with the run.
    const runProfiles = providerTarget?.profileId ? [providerTarget, ...desktopFallbacks(runPrefs, providerTarget) ?? []]
      .flatMap(({ profileId }) => savedPrefs.providers?.find(({ id }) => id === profileId) ?? []) : [];
    const runOverrides = { ...desktopOverrides(runPrefs), hooks: config.hooks, cost: { prices: desktopPrices(runProfiles) } };
    // Penguin can authenticate harness-configured servers too. Vendor sharing
    // remains limited to explicit desktop assignments.
    const servers = runtime.mcp === "local" ? config.mcpServers : runPrefs.mcp;
    const mcp = await runtimeMcp(runtime, capabilityIds, runWorkspace, servers, (name) => {
      if (pathname === "/api/tools") send("mcp_connection", { name, status: "credential-unavailable" });
      send("log", `MCP unavailable: ${name}. Its saved credential could not be unlocked.`);
    });
    runSecrets.push(...mcp.secrets);
    orchestrator?.addSecrets(mcp.secrets);
    const proxied = await proxyStdioMcp(runtime, mcp.proxiedStdio, mcp.secrets, abort.signal, (text) => send("log", text));
    cleanupStdioProxies = proxied.cleanup;
    runSecrets.push(...proxied.secrets);
    orchestrator?.addSecrets(proxied.secrets);
    // Snapshots of the files each turn changes, for GET /api/sessions/:id/checkpoints. Native chat runs only:
    // external runtimes write files themselves and report no change artifacts.
    let continuedAt = continueSession && runSession ? Math.min(regenerateAt ?? Infinity, runSession.events.length) - 1 : -1;
    while (continuedAt >= 0 && (runSession!.events[continuedAt].type !== "user" || runSession!.events[continuedAt].reverted)) continuedAt--;
    const checkpoints = isChatRun && runtime.id === defaultRuntime.id ? new TurnCheckpointRecorder({
      store: turnCheckpoints, workspace: runWorkspace, isDenied: (file) => sandbox.isToolPathDenied(file), sessionId: () => active.sessionId,
      turn: continuedAt >= 0 ? { eventIndex: continuedAt, timestamp: runSession!.events[continuedAt].timestamp } : undefined,
    }) : undefined;
    // Substantial documents and code of every chat run are kept as artifacts, whichever runtime wrote them.
    const capture = isChatRun ? new ArtifactCapture({
      runId: id, store: artifactStore, workspace: runWorkspace, isDenied: (file) => sandbox.isToolPathDenied(file),
      sessionId: () => active.sessionId, scrub: scrubRunError, onArtifact: (action, artifact) => publishArtifact(action, artifact, null),
    }) : undefined;
    const observed = checkpoints?.observe(runtime) ?? runtime;
    const chatOptions: Parameters<typeof runRuntimeChat>[0] = {
      runtime: capture?.observe(observed) ?? observed, policy, workspace: runWorkspace, penguinHome, session: runSession, projectId,
      handoff: handoffFrom && runSession ? { text: buildHandoff(runSession.events, mcp.secrets),
        settings: { ...handoffSettings, permissionPreset, ...(runtimeSelection ? { runtimeSelection } : {}) } } : undefined,
      signal: abort.signal, prompt, attachments, messageAttachments, selection: runtimeSelection,
      skills: config.skills?.filter(({ id }) => capabilityIds.has(`skill:${id}`)), agentSettings: runSettings.agent,
      mcpServers: [...mcp.shared, ...proxied.servers], secrets: runSecrets, orchestrator, orchestratorMcp, subagentTranscripts, responseId: (turn) => `${id}:${turn}`, send, permissionPreset,
      claimSession: async (sessionId) => {
        release ??= await claimSession(sessionId, id);
        // A pooled browser slot learns its conversation once the run has one.
        browser?.setSession?.(sessionId, browserLabel);
      },
      registerSteer: (handler) => {
        if (active.steer === handler) return;
        active.steer = handler;
        send(handler ? "steer_ready" : "steer_closed", { id });
      },
      canEdit, interact, approve,
      native: argv && { argv, desktop: {
        capabilityIds, agents, tool, continueSession, command, commandArgs, regenerateAt, initialTool, permissionPreset,
        reasoning: runReasoning?.effective, persistModel, persistReasoning: input.persistReasoning === true && input.reasoning !== undefined,
        requireReasoningEffort: runReasoning?.effective !== "default", listTools: pathname === "/api/tools", mcpProbe,
        providerTarget, fallbackTargets: desktopFallbacks(runPrefs, providerTarget, settings.preferences?.key),
        providerName: selected?.label,
        contextWindow: selected && providerTarget?.model ? desktopModelDetails(selected, providerTarget.model).contextWindow ?? undefined : undefined,
        overrides: { ...runOverrides, skills: config.skills, mcpServers: mcp.local },
        sources: agentSources(project.sources, attachments), messageAttachments, projectId,
        memoryDirectory: runMemory.manager.getBrainPath(), browser, guidance, hostTools,
        ...(orchestrator ? { background: backgroundSource(orchestrator) } : {}),
        subagentControls: active.subagents.controls,
        pauseRequested: active.canPause ? () => Boolean(active.pauseRequested) : undefined,
      } },
    };
    terminal = await runRuntimeChat(chatOptions).then(async (first) => {
      // An external lead's background tasks: each batch of results gets its own turn in the same thread.
      let outcome = first;
      for (let wakes = 0; orchestrator && runtime.id !== defaultRuntime.id && outcome.state === "completed" && !abort.signal.aborted &&
        wakes < BACKGROUND_WAKE_LIMIT && (orchestrator.background.ready || orchestrator.background.running); wakes++) {
        if (!orchestrator.background.ready) {
          send("background", { action: "waiting", running: orchestrator.background.running });
          await orchestrator.background.settled(abort.signal);
        }
        if (abort.signal.aborted || !orchestrator.background.ready || !active.sessionId) break;
        const session = await loadSession({ id: active.sessionId, penguinHome });
        const results = orchestrator.background.take();
        const delivered = backgroundOutcomes(results);
        send("background", { action: "delivered", taskIds: delivered.taskIds });
        outcome = await runRuntimeChat({ ...chatOptions, session, handoff: undefined, prompt: backgroundResultsMessage(results),
          attachments: [], messageAttachments: [], background: backgroundMarker(delivered) });
      }
      return outcome;
    }).finally(() => {
      accepting = false;
      // Secrets of a run that never got a conversation are dropped; otherwise they move to it.
      if (secretChat() === secretRunKey) secretVault.clear(secretRunKey);
    });
  } catch (error) {
    if (!response.headersSent) {
      if (originSink) log.detach(originSink);
      if (onResponseClose) response.off("close", onResponseClose);
      throw error;
    }
    terminal = { state: "failed", code: 1, error: scrubRunError(error instanceof Error ? error.message : String(error)) };
  } finally {
    revokeOrchestrator?.();
    orchestrator?.close();
    await closeDelegateMcp?.().catch(() => undefined);
    await cleanupStdioProxies?.().catch(() => undefined);
    for (const decide of [...active.approvals.values()]) decide({ allow: false });
    browser?.end();
    if (ctx.browserOwner === id) ctx.browserOwner = undefined;
    clearInterval(heartbeat);
    clearTimeout(detachTimer);
    try { await release?.(); }
    finally { runs.end(id); runPlugins.delete(id); }
  }
  if (abort.signal.aborted) terminal = { state: "cancelled", code: 0 };
  if (guidance) {
    // The loop normally closed it already; this covers runs that failed early.
    guidance.close(terminal.state === "cancelled" ? "stopped" : terminal.state === "completed" ? "completed" : "failed");
    send("steer_closed", { id });
  }
  if (terminal.error) send("error", scrubRunError(terminal.error));
  // A safe pause is a clean completion that /continue resumes.
  const paused = terminal.stopReason === "paused" && terminal.state !== "cancelled";
  const stopped = terminal.state === "cancelled";
  send("finished", { code: terminal.code, stopped, ...(paused ? { paused: true, stopReason: "paused" } : {}) });
  runs.setOutcome(id, { code: terminal.code, stopped, ...(paused ? { paused: true } : {}),
    ...(terminal.error ? { error: scrubRunError(terminal.error).slice(0, 500) } : {}) });
  // Ends this stream and every reattached one.
  log.close();
  runs.releaseLog(id);
  if (isChatRun && !stopped) {
    notify({ kind: terminal.code === 0 ? "finished" : "failed", runId: id, sessionId: active.sessionId ?? null,
      projectId: projectId ?? null, title: terminal.code === 0 ? (paused ? "Run paused" : "Run finished") : "Run failed",
      body: redactedLabel(requestedSession?.title || null, 100) || "A conversation finished its turn." });
  }
}
