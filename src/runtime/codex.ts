import { readAttachedImage } from "../llm/images.js";
import { VERSION } from "../version.js";
import { redactSecretsInString } from "../sessions/index.js";
import { codexRequest } from "./codex-interactions.js";
import { codexCapabilities } from "./capabilities.js";
import { defineRuntime, type RuntimeModel } from "./agent.js";
import { array, count, object, runtimeAbort, runtimeExecutable, runtimeRpc, string } from "./rpc.js";
import { ORCHESTRATOR_HINT, ORCHESTRATOR_TOOL_SPECS } from "./orchestrator-tools.js";
import type { RuntimeActivityDetails } from "../core/tool-display.js";

async function codexConnection(cwd: string) {
  const command = await runtimeExecutable("codex");
  if (!command) throw new Error("Install Codex and restart Code Penguin.");
  return runtimeRpc({ command, args: ["app-server", "--listen", "stdio://"], cwd, environment: "codex" });
}

// Delegation reaches Codex as client-side dynamic tools. Codex accepts
// `thread/start.dynamicTools` only after the client opts into its experimental
// API, so the opt-in is limited to turns that carry an orchestrator.
async function initialize(rpc: Awaited<ReturnType<typeof codexConnection>>, experimental = false) {
  await rpc.request("initialize", { clientInfo: { name: "code_penguin", title: "Code Penguin", version: VERSION },
    ...(experimental ? { capabilities: { experimentalApi: true } } : {}) });
  rpc.notify("initialized");
  const account = await rpc.request("account/read", { refreshToken: false });
  if (account.requiresOpenaiAuth === true && !account.account) throw new Error("Sign in with the official Codex CLI using codex login.");
}

async function modelList(rpc: Awaited<ReturnType<typeof codexConnection>>): Promise<RuntimeModel[]> {
  const result = await rpc.request("model/list", { limit: 100, includeHidden: false });
  const models = new Map<string, RuntimeModel>();
  for (const raw of array(result.data)) {
    const row = object(raw);
    const id = string(row.model).trim();
    if (!id || id.length > 200 || redactSecretsInString(id) !== id || row.hidden === true) continue;
    const name = redactSecretsInString(string(row.displayName)).slice(0, 100) || id;
    const efforts = [...new Set(array(row.supportedReasoningEfforts).map((effort) => string(object(effort).reasoningEffort))
      .filter((effort) => /^[a-z][a-z0-9_-]{0,20}$/.test(effort) && effort !== "default"))];
    const defaultEffort = string(row.defaultReasoningEffort);
    models.set(id, { inputModalities: Array.isArray(row.inputModalities) ? row.inputModalities.map(string) : undefined, id, name, defaultModel: row.isDefault === true, efforts,
      defaultEffort: efforts.includes(defaultEffort) ? defaultEffort : undefined });
  }
  return [...models.values()];
}

export const codexRuntime = defineRuntime({
  features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false },
  session: "vendor", modelSource: "catalog", mcp: "vendor", steering: true, steeringMode: "immediate", capabilities: codexCapabilities,
  id: "codex",
  label: "Codex",
  command: "codex",
  loginCommand: "codex login",
  async models(cwd) {
    const rpc = await codexConnection(cwd);
    try {
      await initialize(rpc);
      return await modelList(rpc);
    } finally { rpc.stop(); }
  },
  async run(turn) {
    turn.signal.throwIfAborted();
    const sandbox = turn.policy === "read-only" ? "read-only"
      : turn.policy === "workspace-write" ? "workspace-write" : "danger-full-access";
    const rpc = await codexConnection(turn.cwd);
    let threadId: string | undefined;
    let turnId: string | undefined;
    let starting = false;
    let ended = false;
    let cancelled = false;
    let ready!: () => void;
    const identified = new Promise<void>((resolve) => { ready = resolve; });
    const buffered: Array<[string, Record<string, unknown>]> = [];
    const reasoningDeltas = new Set<string>();
    let model: string | undefined;
    let steerOffered = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let end!: (error?: Error) => void;
    const complete = new Promise<Error | undefined>((resolve) => { end = resolve; });
    const files = new Map<string, string[]>();
    const messageDeltas = new Set<string>();
    const stopAbort = runtimeAbort(turn.signal, () => {
      if (threadId && turnId) void rpc.request("turn/interrupt", { threadId, turnId }, 2500).catch(() => undefined);
    }, () => rpc.stop());
    rpc.disconnected(end);
    const offerSteer = () => {
      if (steerOffered || !threadId || !turnId) return;
      steerOffered = true;
      turn.onSteer(async (text) => {
        if (ended || turn.signal.aborted || !threadId || !turnId) return false;
        try {
          await rpc.request("turn/steer", {
            threadId, expectedTurnId: turnId,
            input: [{ type: "text", text, text_elements: [] }],
          }, 10_000);
          return true;
        } catch { return false; }
      });
    };
    rpc.requests(async (method, params) => {
      if (starting && !turnId) await identified;
      const current = Boolean(!ended && threadId && turnId && params.threadId === threadId &&
        (params.turnId === turnId || (method === "mcpServer/elicitation/request" && params.turnId === null)));
      return codexRequest(turn, method, params, current, files);
    });
    function notification(method: string, params: Record<string, unknown>) {
      if (!starting || ended || !threadId || params.threadId !== threadId) return;
      if (!turnId) {
        if (buffered.length >= 4096) throw new Error("Too many notifications before turn identification.");
        buffered.push([method, params]);
        return;
      }
      const id = method.startsWith("turn/") ? object(params.turn).id : params.turnId;
      if (id !== turnId) return;
      if (method === "item/agentMessage/delta") {
        messageDeltas.add(string(params.itemId));
        turn.onEvent({ type: "text", delta: string(params.delta) });
      } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
        reasoningDeltas.add(string(params.itemId) + (method.endsWith("/textDelta") ? ":content" : ":summary"));
        turn.onEvent({ type: "reasoning", delta: string(params.delta) });
      } else if (method === "item/started" || method === "item/completed") {
        const item = object(params.item);
        const id = string(item.id);
        const kind = string(item.type);
        if (kind === "agentMessage" && method === "item/completed" && !messageDeltas.has(id)) {
          turn.onEvent({ type: "text", delta: string(item.text) });
        } else if (kind === "reasoning" && method === "item/completed") {
          for (const field of ["summary", "content"]) {
            const delta = array(item[field]).map(string).join("\n");
            if (delta && !reasoningDeltas.has(id + ":" + field)) turn.onEvent({ type: "reasoning", delta });
          }
        } else if (id && ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"].includes(kind)) {
          if (kind === "fileChange") {
            const changes = array(item.changes).map(object).flatMap(({ path, kind }) => {
              const move = object(kind).move_path;
              return move == null ? [string(path)] : [string(path), string(move)];
            });
            if (method === "item/started" && changes.length && changes.every(Boolean)) files.set(id, changes);
            else files.delete(id);
          }
          turn.onEvent({ type: "activity", id, name: string(item.tool) || kind,
            status: string(item.status) || (method === "item/started" ? "in progress" : "completed"),
            ...(kind === "commandExecution" && string(item.command) ? { command: string(item.command) } : {}),
            ...(kind === "webSearch" || kind === "mcpToolCall" || kind === "fileChange" ? { details: activityDetails(kind, item) } : {}),
            ...(kind === "commandExecution" && Number.isInteger(item.exitCode) ? { exitCode: item.exitCode as number } : {}),
            output: string(item.aggregatedOutput) || array(object(item.result).content).map(object)
              .filter(({ type }) => type === "text").map(({ text }) => string(text)).join("\n") || undefined });
        }
      } else if (method === "thread/tokenUsage/updated") {
        const usage = object(params.tokenUsage);
        const last = object(usage.last);
        const inputTokens = count(last.inputTokens);
        if (inputTokens !== undefined) turn.onEvent({ type: "usage", metadata: {
          providerId: "codex", providerName: "Codex", requestedModel: model, modelSource: "requested",
          contextTokens: inputTokens, contextTokensSource: "reported", contextWindow: count(usage.modelContextWindow),
          usage: { reported: { promptTokens: inputTokens, completionTokens: count(last.outputTokens), totalTokens: count(last.totalTokens),
            cachedInputTokens: count(last.cachedInputTokens), reasoningOutputTokens: count(last.reasoningOutputTokens) }, estimated: {} },
        } });
      } else if (method === "turn/completed") {
        const result = object(params.turn);
        ended = true;
        cancelled = result.status === "interrupted";
        const detail = string(object(result.error).message) || string(result.error);
        end(result.status === "completed" || cancelled ? undefined :
          new Error(redactSecretsInString(detail) || "Codex could not complete the turn. Reopen this chat to resume."));
      }
    }
    rpc.notifications(notification);
    try {
      await initialize(rpc, Boolean(turn.orchestrator));
      let effort: string | undefined;
      let images = true;
      if (turn.selection || turn.attachments.length) {
        const models = await modelList(rpc);
        const selected = models.find(({ id, defaultModel }) => turn.selection?.model ? id === turn.selection.model : defaultModel);
        if (!selected && turn.selection?.model) throw new Error("Codex no longer advertises this model. Pick an available model.");
        if (selected) {
          images = selected.inputModalities?.includes("image") ?? true;
          if (turn.selection) model = selected.id;
          const requested = turn.selection?.effort;
          if (requested && requested !== "default" && !selected.efforts.includes(requested)) {
            throw new Error("Codex does not advertise that reasoning effort for this model.");
          }
          effort = requested && requested !== "default" ? requested : selected.defaultEffort;
        }
      }
      turn.signal.throwIfAborted();
      // Keep approvals off during thread setup. Enable interactive requests only
      // for an identified turn after validating the returned sandbox.
      const sessionOptions = { cwd: turn.cwd, sandbox,
        ...(turn.policy === "workspace-write"
          ? { config: { sandbox_workspace_write: { writable_roots: [turn.cwd] } } }
          : {}),
        ...(model ? { model } : {}),
        approvalPolicy: "never", approvalsReviewer: "user" };
      // Codex keeps dynamic tools with the thread; `thread/resume` cannot add them.
      const dynamicTools = turn.orchestrator && !turn.threadId ? [...ORCHESTRATOR_TOOL_SPECS, ...(turn.orchestrator.tools?.specs ?? [])].map(({ name, description, inputSchema }) =>
        ({ type: "function", name, description, inputSchema })) : undefined;
      const opened = turn.threadId
        ? await rpc.request("thread/resume", { ...sessionOptions, threadId: turn.threadId, excludeTurns: !turn.previousTurnId })
        : await rpc.request("thread/start", { ...sessionOptions, ...(dynamicTools ? { dynamicTools } : {}) });
      threadId = string(object(opened.thread).id);
      if (!threadId || (turn.threadId && threadId !== turn.threadId)) throw new Error("Codex did not open the requested thread.");
      const activeSandbox = string(object(opened.sandbox).type);
      const expectedSandbox = turn.policy === "read-only" ? "readOnly"
        : turn.policy === "workspace-write" ? "workspaceWrite" : "dangerFullAccess";
      if (activeSandbox !== expectedSandbox) {
        throw new Error("Codex did not confirm the requested sandbox. The prompt was not sent.");
      }
      if (turn.policy === "workspace-write") {
        for (const root of array(object(opened.sandbox).writableRoots)) {
          if (!string(root) || !await turn.canEdit(string(root))) throw new Error("Codex returned an unsafe writable root.");
        }
      }
      const resumedTurns = array(object(opened.thread).turns).map(object);
      if (turn.threadId && resumedTurns.some((item) => item.status === "inProgress")) {
        throw new Error("Codex still has an active turn. Wait for it to finish before sending another prompt.");
      }
      if (turn.previousTurnId && resumedTurns.some((item) => item.id === turn.previousTurnId && item.status === "completed")) {
        turn.onEvent({ type: "notice", name: "log", data: "Codex completed the previous turn after the connection was lost." });
      }
      if (opened.cwd && opened.cwd !== turn.cwd) throw new Error("Codex returned a different workspace.");
      model = string(opened.model) || model;
      await turn.onThread(threadId);
      turn.signal.throwIfAborted();
      const userInput: Array<Record<string, unknown>> = [{ type: "text", text: turn.prompt, text_elements: [] }];
      for (const skill of turn.skills ?? []) {
        userInput.push({ type: "text", text: `Selected skill: ${skill.name}\n${skill.instructions}`, text_elements: [] });
      }
      if (turn.preferences) userInput.push({ type: "text", text: turn.preferences, text_elements: [] });
      if (dynamicTools) userInput.push({ type: "text", text: ORCHESTRATOR_HINT, text_elements: [] });
      let bytesLeft = 20 * 1024 * 1024;
      for (const attachment of images ? turn.attachments : []) {
        const image = await readAttachedImage(attachment, bytesLeft);
        if (!image) continue;
        bytesLeft -= image.bytes.length;
        userInput.push({ type: "image", url: `data:${image.mimeType};base64,${image.bytes.toString("base64")}` });
      }
      turn.signal.throwIfAborted();
      starting = true;
      const sandboxPolicy = turn.policy === "workspace-write"
        ? { type: "workspaceWrite", writableRoots: [turn.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
        : turn.policy === "read-only" ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };
      const started = await rpc.request("turn/start", {
        threadId, sandboxPolicy, approvalPolicy: turn.policy === "full-access" ? "never" : "on-request",
        input: userInput, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      });
      const id = string(object(started.turn).id);
      if (!/^[\w.:-]{1,256}$/.test(id)) throw new Error("Codex did not return a valid turn ID.");
      try { await turn.onTurnId?.(id); }
      catch (error) {
        await rpc.request("turn/interrupt", { threadId, turnId: id }, 2500).catch(() => undefined);
        throw error;
      }
      turnId = id;
      ready();
      offerSteer();
      for (const [method, params] of buffered) notification(method, params);
      buffered.length = 0;
      if (turn.signal.aborted && turnId) void rpc.request("turn/interrupt", { threadId, turnId }, 2500).catch(() => undefined);
      deadline = setTimeout(() => {
        end(new Error("Codex did not complete the turn within 30 minutes. Reopen this chat to resume."));
        if (threadId && turnId) void rpc.request("turn/interrupt", { threadId, turnId }, 2500).catch(() => undefined);
      }, 30 * 60_000);
      deadline.unref();
      const error = await complete;
      await rpc.request("thread/unsubscribe", { threadId }, 2500).catch(() => undefined);
      await rpc.finish();
      if (error) throw error;
      if (cancelled) return { state: "cancelled", code: 0 };
    } finally {
      ended = true;
      ready();
      if (steerOffered) turn.onSteer(undefined);
      clearTimeout(deadline);
      stopAbort();
      rpc.stop();
    }
  },
});

/**
 * Structured fields of a Codex item for the activity display. Codex reports a
 * web search's query and the page an action opened, never the search results.
 */
export function activityDetails(kind: string, item: Record<string, unknown>): RuntimeActivityDetails {
  if (kind === "webSearch") {
    const action = object(item.action);
    const type = string(action.type);
    const url = /^(openPage|open_page|findInPage|find_in_page)$/.test(type) ? string(action.url) : "";
    return { kind, ...(string(item.query) || string(action.query) ? { query: string(item.query) || string(action.query) } : {}),
      ...(url ? { url } : {}) };
  }
  if (kind === "mcpToolCall") {
    return { kind, ...(string(item.server) ? { server: string(item.server) } : {}), ...(string(item.tool) ? { tool: string(item.tool) } : {}),
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}), ...(item.result !== undefined ? { result: item.result } : {}) };
  }
  if (kind === "fileChange") {
    const paths = array(item.changes).map(object).map((change) => string(object(change.kind).move_path) || string(change.path)).filter(Boolean);
    return { kind, ...(paths.length ? { paths } : {}) };
  }
  return { kind };
}
