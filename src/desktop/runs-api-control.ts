// PENGUIN: Routes for active runs: open approvals, run status and reattached event streams, stop, pause, guidance, and the
// workspace preview. They act on the run they name and never start one (runs-api-run.ts).
import type { IncomingMessage, ServerResponse } from "node:http";
import { GUIDANCE_LIMITS } from "../core/guidance.js";
import { handleApprovalCacheRoute } from "./approval-cache-api.js";
import { bodyOf, json, responseSink } from "./http-core.js";
import { PreviewError } from "./preview-server.js";
import { RequestError, record } from "./request.js";
import { RUN_LIMITS } from "./run-registry.js";
import { redactedLabel } from "./runs-api-interaction.js";
import type { RunRouteContext } from "./runs-api-types.js";

/** Paths handleRunControlRoute may answer. The server checks it first, so other routes do not wait for this handler. */
export const RUN_CONTROL_ROUTES = /^\/api\/(?:approvals?$|approvals\/cache(?:\/clear)?$|runs(?:\/|$)|stop$|subagent\/stop$|pause$|steer(?:\/cancel)?$|preview(?:\/(?:start|stop))?$)/;

/** How long POST /api/approval waits for an immediate-steering runtime to take a deny-with-instruction note. */
const APPROVAL_STEER_TIMEOUT_MS = 10_000;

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
    { by: "user", ...(note ? { instruction: redactedLabel(note, 2000) ?? undefined } : {}) });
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
  if (await handleApprovalCacheRoute(request, response, url, ctx)) return true;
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
      if (approval.subagentId === agent.id) slot.approvals.get(approval.id)?.({ allow: false }, { by: "subagent_stopped" });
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
