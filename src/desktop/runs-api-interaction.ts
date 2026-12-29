// PENGUIN: What a run asks its user: tool approvals and runtime questions, ask_user and request_secret. Every request is an
// `approval` event that waits for POST /api/approval (runs-api-control.ts). Only redacted copies are kept for re-delivery.
import { randomUUID } from "node:crypto";
import type { ToolApprovalRequest } from "../core/loop.js";
import type { InteractionResponse } from "../runtime/agent.js";
import { PAYLOAD_TRUNCATED_MARKER, redactPayloadDetailed, redactSecretsInString } from "../sessions/index.js";
import { ASK_USER_LIMITS, type ChatSecrets } from "./agent-tools.js";
import { APPROVAL_LABEL_CHARS, approvalRisk, createRunApprovalCache } from "./approval-cache.js";
import {
  approvalSummary, RUN_LIMITS, type ApprovalClosedEvent, type ApprovalDecisionDetail, type ApprovalForm, type ApprovalKind, type PendingApproval,
} from "./run-registry.js";
import type { ActiveRun } from "./runs-api-types.js";
import { isSecretName, scrubSecretValue, SECRET_LIMITS, secretValueError } from "./secret-vault.js";

/** Longest approval tool name and reason kept for storage and re-delivery. */
const APPROVAL_TEXT_LIMITS = { tool: 200, reason: 4096 } as const;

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

// ---- Approvals ------------------------------------------------------------------

/** The run's way to its user. Requests are shown one at a time. */
export interface RunApprovals {
  /** Shows a request and waits for the answer. A stopped or ended run and a stopping helper are denied without asking. */
  interact(request: ToolApprovalRequest): Promise<InteractionResponse>;
  /** Asks to allow a tool call, unless "Allow for this run" already covers it. */
  approve(request: ToolApprovalRequest): Promise<boolean>;
  /** The runtime has returned: later requests are denied. */
  close(): void;
}

/** Who asked, from the caller's scope: `delegate:<id>` or `subagent:<id>`. The lead agent has none. */
function requesterOf(scope: unknown): Pick<PendingApproval, "requester" | "subagentId"> {
  const [, requester, subagentId] = /^(delegate|subagent):(.+)$/s.exec(typeof scope === "string" ? scope : "") ?? [];
  return subagentId ? { requester: requester as "delegate" | "subagent", subagentId } : {};
}

export function createRunApprovals({ id, ctx, plan, slot, signal, knownSecrets, send, scrub }: ActiveRun): RunApprovals {
  const { notify } = ctx;
  const { requestedSession, projectId, runWorkspace } = plan;
  // "Allow for this run" approvals: in memory, for this run only. The slot carries them so the user can list and clear them.
  const approvalCache = slot.approvalCache = createRunApprovalCache(undefined, { scrub });
  let accepting = true;
  let queue = Promise.resolve();
  /** Nothing is asked or allowed any more: the run is stopped or over, or the helper that asks is being stopped. */
  const refused = (subagentId: string | undefined) =>
    !accepting || signal.aborted || Boolean(subagentId && slot.subagents.controls.isStopping(subagentId));
  /** The parts of a request every copy shows. Tool and reason are bounded like args; every cut is marked so the UI can say so. */
  const redactRequest = (request: ToolApprovalRequest) => {
    const tool = boundedApprovalText(scrub(String(request.tool ?? "")), APPROVAL_TEXT_LIMITS.tool);
    const reason = boundedApprovalText(scrub(String(request.reason ?? "")), APPROVAL_TEXT_LIMITS.reason);
    const redacted = redactPayloadDetailed(request.args ?? {}, knownSecrets);
    return { tool: tool.text, reason: reason.text, args: redacted.value as Record<string, unknown>,
      truncated: tool.truncated || reason.truncated || redacted.truncated };
  };
  const interact = (request: ToolApprovalRequest): Promise<InteractionResponse> => {
    // A batch is every request queued while earlier ones are open: the UI shows "n of m".
    if (slot.batch.total === slot.batch.done) slot.batch = { total: 0, done: 0 };
    slot.batch.total++;
    const { scope, ...publicRequest } = request;
    const asker = requesterOf(scope);
    const { subagentId } = asker;
    // A helper waits from the moment it asks, also behind another open request.
    const waiting = (change: 1 | -1) => {
      const status = subagentId && slot.subagents.approval(subagentId, change);
      if (status) send("agent_status", { id: subagentId, status });
    };
    waiting(1);
    const pending = queue.then(() => new Promise<InteractionResponse>((resolve) => {
      if (refused(subagentId)) {
        slot.batch.done++;
        return resolve({ allow: false });
      }
      const approvalId = randomUUID();
      const createdAt = Date.now();
      const expiresAt = createdAt + RUN_LIMITS.approvalTimeoutMs;
      const deny = () => decide({ allow: false }, { by: "aborted" });
      const timeout = setTimeout(() => decide({ allow: false }, { by: "expired" }), RUN_LIMITS.approvalTimeoutMs);
      function decide(reply: InteractionResponse, { by, instruction }: ApprovalDecisionDetail) {
        clearTimeout(timeout);
        signal.removeEventListener("abort", deny);
        slot.approvals.delete(approvalId);
        slot.pending.delete(approvalId);
        slot.batch.done++;
        // Names the request again, so a client that never saw it can still say what was decided. Never the answers themselves.
        const closed: ApprovalClosedEvent = { id: approvalId, allow: reply.allow, by,
          remembered: reply.allow && reply.remember === true && record.canRemember, kind, ...(form ? { form } : {}),
          tool: scrub(record.tool), summary: scrub(record.summary), ...placed, decidedAt: Date.now(),
          ...(by === "expired" || by === "aborted" ? { reason: by } : {}), ...(instruction ? { instruction } : {}) };
        send("approval_closed", closed);
        resolve(reply);
      }
      slot.approvals.set(approvalId, decide);
      signal.addEventListener("abort", deny, { once: true });
      // The server keeps (and re-delivers) only a redacted copy: secrets, the
      // run's own credentials and every environment or header value are removed.
      const { kind: requestKind, form: requestForm } = publicRequest as { kind?: unknown; form?: unknown };
      const kind: ApprovalKind = requestKind === "input" || requestKind === "elicitation" || requestKind === "permission"
        ? requestKind : "tool";
      const form: ApprovalForm | undefined = requestForm === "questions" || requestForm === "secrets" ? requestForm : undefined;
      const { tool, reason, args, truncated: cut } = redactRequest(request);
      // Other request fields (questions, options, schemas) are redacted and bounded the same way.
      const { tool: _tool, reason: _reason, args: _args, ...extraFields } = publicRequest;
      const redactedExtra = redactPayloadDetailed(extraFields, knownSecrets);
      const extra = (redactedExtra.value && typeof redactedExtra.value === "object" && !Array.isArray(redactedExtra.value)
        ? redactedExtra.value : {}) as Record<string, unknown>;
      const truncated = cut || redactedExtra.truncated;
      const summary = approvalSummary({ tool, reason, args });
      // Structured risk (level, action, command and cwd, paths, diff stat): strings from the redacted args only;
      // the raw args feed line counts, rule signals and `hidden-content` (signal codes only, never raw text).
      let risk: PendingApproval["risk"];
      try { risk = approvalRisk({ kind, tool, args, rawArgs: publicRequest.args, workspace: runWorkspace, truncated }); }
      catch { risk = undefined; }
      /** Where the request belongs in the conversation. */
      const placed = { ...(typeof publicRequest.callId === "string" ? { callId: publicRequest.callId } : {}),
        ...(slot.turnId ? { turnId: slot.turnId } : {}), ...asker };
      const meta = { sessionId: slot.sessionId ?? null, projectId: projectId ?? null, title: slot.info.label ?? null, createdAt, expiresAt,
        batchIndex: slot.batch.done + 1, batchCount: slot.batch.total };
      const stored = { ...extra, id: approvalId, runId: id, tool, reason, args, ...meta, kind, summary,
        ...(risk ? { risk } : {}), ...placed, redacted: true, ...(truncated ? { truncated: true } : {}) };
      const eventSeq = send("approval", { id: approvalId, runId: id, ...publicRequest, ...meta, kind, summary, ...(risk ? { risk } : {}),
        ...placed }, stored);
      const record: PendingApproval = { id: approvalId, runId: id, sessionId: meta.sessionId, projectId: meta.projectId, title: meta.title, kind,
        ...(form ? { form } : {}), tool, reason, summary, args, ...(truncated ? { truncated: true } : {}), ...(risk ? { risk } : {}),
        ...(typeof publicRequest.turn === "number" ? { turn: publicRequest.turn } : {}), ...placed,
        canRemember: Boolean(publicRequest.canRemember), createdAt, expiresAt, batchIndex: meta.batchIndex,
        batchCount: meta.batchCount, eventSeq, redacted: true };
      slot.pending.set(approvalId, record);
      notify({ kind: "approval", runId: id, sessionId: meta.sessionId, projectId: meta.projectId,
        title: kind === "input" || kind === "elicitation" ? "Input needed" : "Approval needed",
        body: `${requestedSession?.title ? `${redactedLabel(requestedSession.title, 100)}: ` : ""}${kind === "input" || kind === "elicitation"
          ? "a question is waiting for your answer." : "a request is waiting for your approval."}` });
    }));
    queue = pending.then(() => waiting(-1));
    return pending;
  };
  const approve = async (request: ToolApprovalRequest): Promise<boolean> => {
    // Before the cache: a remembered approval must not keep a stopped run or helper working.
    if (refused(requesterOf(request.scope).subagentId)) return false;
    // An always-ask tool is never answered from the cache and cannot be remembered.
    const key = request.always ? undefined : approvalCache.key(request);
    if (key && approvalCache.use(key)) return true;
    const reply = await interact({ ...request, canRemember: Boolean(key) });
    if (reply.allow && reply.remember && key) {
      const { tool, reason, args } = redactRequest(request);
      // Longer than it is shown: the list scrubs it again, and a secret must not straddle the cut.
      approvalCache.remember(key, { tool, label: approvalSummary({ tool, reason, args }, APPROVAL_LABEL_CHARS + 1024) });
    }
    return reply.allow;
  };
  return { interact, approve, close: () => { accepting = false; } };
}

// ---- Questions ------------------------------------------------------------------

/** ask_user: the questions card, which never counts as an approval and asks in every mode. */
export function createAskUser({ interact }: Pick<RunApprovals, "interact">) {
  return async (args: Record<string, unknown>, signal?: AbortSignal) => {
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
}

// ---- Secrets --------------------------------------------------------------------

/** The secrets the user entered for the run's chat, in this run or an earlier one. */
export interface RunSecrets {
  /** request_secret and the shell's access to the values. Chat runs only. */
  chatSecrets: ChatSecrets | undefined;
  /** Every form of the values, for scrubbing. */
  forms(): string[];
  /** Drops the values of a run that never got a conversation; otherwise they have moved to it. */
  close(): void;
}

/** A value as it is and as it appears inside JSON text. */
const secretForms = (values: readonly string[]) => values.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);

/**
 * Secrets the user enters for this chat (request_secret, src/desktop/secret-vault.ts). They are kept
 * under the run until the conversation has an ID. Every form of a value joins the run's scrub lists.
 */
export function createRunSecrets({ id, ctx, plan, slot, addSecrets }: ActiveRun, { interact }: Pick<RunApprovals, "interact">): RunSecrets {
  const { secretVault } = ctx;
  const secretRunKey = `run:${id}`;
  const secretChat = () => {
    if (!slot.sessionId) return secretRunKey;
    secretVault.move(secretRunKey, slot.sessionId);
    return slot.sessionId;
  };
  const forms = () => secretForms(secretVault.values(secretChat()));
  addSecrets(forms());
  const chatSecrets: ChatSecrets | undefined = plan.isChatRun ? {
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
      addSecrets(secretForms(Object.values(values)));
      return { stored: [...wanted.keys()],
        note: "Pass these names in the secrets argument of the shell or bash tool; each becomes an environment variable for that command only." };
    },
    environment: (names) => secretVault.environment(secretChat(), names),
    scrub: (value) => scrubSecretValue(value, secretVault.values(secretChat())),
  } : undefined;
  return { chatSecrets, forms, close: () => { if (secretChat() === secretRunKey) secretVault.clear(secretRunKey); } };
}
