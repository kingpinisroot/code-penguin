import { readAttachedImage } from "../llm/images.js";
import { VERSION } from "../version.js";
import { redactSecretsInString } from "../sessions/index.js";
import type { AgentRuntime, RuntimeModel } from "./agent.js";
import { array, count, object, runtimeAbort, runtimeExecutable, runtimeRpc, string } from "./rpc.js";

async function codexConnection(cwd: string) {
  const command = await runtimeExecutable("codex");
  if (!command) throw new Error("Install Codex and restart Code Penguin.");
  return runtimeRpc({ command, args: ["app-server", "--listen", "stdio://"], cwd });
}

async function initialize(rpc: Awaited<ReturnType<typeof codexConnection>>) {
  await rpc.request("initialize", { clientInfo: { name: "code_penguin", title: "Code Penguin", version: VERSION } });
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
    models.set(id, { id, name, defaultModel: row.isDefault === true, efforts,
      defaultEffort: efforts.includes(defaultEffort) ? defaultEffort : undefined });
  }
  return [...models.values()];
}

export const codexRuntime: AgentRuntime = {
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
        if (!threadId || !turnId) return false;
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
      if (method === "item/commandExecution/requestApproval") {
        // A command escalation runs outside the thread sandbox. Only the
        // explicitly unrestricted policy may accept one.
        return { decision: turn.policy === "full-access" ? "accept" : "decline" };
      }
      if (method !== "item/fileChange/requestApproval") return undefined;
      if (turn.policy === "full-access") return { decision: "accept" };
      const itemId = string(params.itemId);
      const targets = files.get(itemId);
      // A request to broaden a sandbox grant can outlive an item. Never grant it.
      if (params.threadId !== threadId || turn.policy !== "workspace-write" || params.grantRoot || !targets?.length) {
        return { decision: "decline" };
      }
      if (!(await Promise.all(targets.map(turn.canEdit))).every(Boolean)) return { decision: "decline" };
      const approved = await turn.approve({ tool: "Codex file changes", args: { paths: targets },
        reason: "Codex requested approval for workspace file changes.", turn: 1 });
      return { decision: approved ? "accept" : "decline" };
    });
    rpc.notifications((method, params) => {
      if (!threadId || params.threadId !== threadId || (turnId && params.turnId && params.turnId !== turnId)) return;
      if (method === "turn/started") {
        turnId = string(object(params.turn).id);
        offerSteer();
        if (turn.signal.aborted && turnId) void rpc.request("turn/interrupt", { threadId, turnId }, 2500).catch(() => undefined);
      } else if (method === "item/agentMessage/delta") {
        messageDeltas.add(string(params.itemId));
        turn.onEvent({ type: "text", delta: string(params.delta) });
      } else if (method === "item/reasoning/summaryTextDelta") {
        turn.onEvent({ type: "reasoning", delta: string(params.delta) });
      } else if (method === "item/started" || method === "item/completed") {
        const item = object(params.item);
        const id = string(item.id);
        const kind = string(item.type);
        if (kind === "agentMessage" && method === "item/completed" && !messageDeltas.has(id)) {
          turn.onEvent({ type: "text", delta: string(item.text) });
        } else if (id && ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"].includes(kind)) {
          if (kind === "fileChange") {
            const changes = array(item.changes).map((change) => string(object(change).path));
            if (changes.length && changes.every(Boolean)) files.set(id, changes);
          }
          turn.onEvent({ type: "activity", id, name: string(item.tool) || kind,
            status: string(item.status) || (method === "item/started" ? "in progress" : "completed"),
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
          usage: { reported: { promptTokens: inputTokens, completionTokens: count(last.outputTokens), totalTokens: count(last.totalTokens) }, estimated: {} },
        } });
      } else if (method === "turn/completed") {
        const result = object(params.turn);
        end(result.status === "completed" ? undefined : new Error(
          result.status === "interrupted" ? "Codex turn interrupted." : "Codex could not complete the turn. Reopen this chat to resume."));
      }
    });
    try {
      await initialize(rpc);
      let effort: string | undefined;
      if (turn.selection) {
        const models = await modelList(rpc);
        const selected = models.find(({ id, defaultModel }) => turn.selection?.model ? id === turn.selection.model : defaultModel);
        if (!selected && turn.selection.model) throw new Error("Codex no longer advertises this model. Pick an available model.");
        if (selected) {
          model = selected.id;
          const requested = turn.selection.effort;
          if (requested && requested !== "default" && !selected.efforts.includes(requested)) {
            throw new Error("Codex does not advertise that reasoning effort for this model.");
          }
          effort = requested && requested !== "default" ? requested : selected.defaultEffort;
        }
      }
      turn.signal.throwIfAborted();
      // The sandbox is the boundary for every preset, so approvals are never
      // needed: read-only cannot write, workspace-write is confined, and
      // full-access is unrestricted.
      const sessionOptions = { cwd: turn.cwd, sandbox, ...(model ? { model } : {}),
        approvalPolicy: "never", approvalsReviewer: "user" };
      const opened = turn.threadId
        ? await rpc.request("thread/resume", { ...sessionOptions, threadId: turn.threadId, excludeTurns: true })
        : await rpc.request("thread/start", sessionOptions);
      threadId = string(object(opened.thread).id);
      if (!threadId || (turn.threadId && threadId !== turn.threadId)) throw new Error("Codex did not open the requested thread.");
      const activeSandbox = string(object(opened.sandbox).type);
      const expectedSandbox = turn.policy === "read-only" ? "readOnly"
        : turn.policy === "workspace-write" ? "workspaceWrite" : "dangerFullAccess";
      if (activeSandbox !== expectedSandbox) {
        throw new Error("Codex did not confirm the requested sandbox. The prompt was not sent.");
      }
      model = string(opened.model) || model;
      await turn.onThread(threadId);
      turn.signal.throwIfAborted();
      const userInput: Array<Record<string, unknown>> = [{ type: "text", text: turn.prompt, text_elements: [] }];
      let bytesLeft = 20 * 1024 * 1024;
      for (const attachment of turn.attachments) {
        const image = await readAttachedImage(attachment, bytesLeft);
        if (!image) continue;
        bytesLeft -= image.bytes.length;
        userInput.push({ type: "image", url: `data:${image.mimeType};base64,${image.bytes.toString("base64")}` });
      }
      const started = await rpc.request("turn/start", { threadId, input: userInput, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      turnId ||= string(object(started.turn).id);
      offerSteer();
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
    } finally {
      if (steerOffered) turn.onSteer(undefined);
      clearTimeout(deadline);
      stopAbort();
      rpc.stop();
    }
  },
};
