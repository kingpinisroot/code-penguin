import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { readAttachedImage } from "../llm/images.js";
import { VERSION } from "../version.js";
import { redactSecretsInString } from "../sessions/index.js";
import { codexRequest } from "./codex-interactions.js";
import { codexCapabilities } from "./capabilities.js";
import { defineRuntime, type RuntimeModel } from "./agent.js";
import { array, count, object, runtimeAbort, runtimeExecutable, runtimeRpc, string } from "./rpc.js";
import { ORCHESTRATOR_HINT, ORCHESTRATOR_TOOL_SPECS } from "./orchestrator-tools.js";
import type { RuntimeActivityDetails } from "../core/tool-display.js";
import { gitExecutionPaths } from "../sandbox/git-execution.js";
import { isInside } from "../util/pathContainment.js";

async function codexCommand() {
  const command = await runtimeExecutable("codex");
  if (!command) throw new Error("Install Codex and restart Code Penguin.");
  return command;
}

async function codexConnection(cwd: string, command?: string, env?: Record<string, string>) {
  return runtimeRpc({ command: command ?? await codexCommand(), args: ["app-server", "--listen", "stdio://"], cwd, environment: "codex", env });
}

/**
 * Penguin's Codex permission profiles (https://learn.chatgpt.com/docs/permissions). The built-in
 * `:read-only` and `:workspace` profiles let commands read the whole disk, including other projects
 * and the sign-ins of other tools. These deny everything except Codex's minimal system paths, its
 * own install and the workspace. Workspace Write gives commands a private temp folder (`:tmpdir`,
 * see `run`) and keeps the shared /tmp hidden.
 */
export const CODEX_PROFILES = { "read-only": "code-penguin-read-only", "workspace-write": "code-penguin-workspace" } as const;

export function codexPermissionProfile(policy: keyof typeof CODEX_PROFILES, options: { installRoot?: string; cwd?: string;
  /** Absolute paths in the workspace that stay read-only: Codex protects .git itself, not hooks folders elsewhere. */
  readOnly?: readonly string[] } = {}) {
  const { installRoot, cwd, readOnly = [] } = options;
  return {
    extends: policy === "read-only" ? ":read-only" : ":workspace",
    filesystem: {
      ":root": "deny", ":minimal": "read",
      ...(policy === "read-only" ? { ":workspace_roots": { ".": "read" } } : {
        ":tmpdir": "write",
        // On the same path deny wins over write: a workspace that is /tmp or contains it keeps /tmp.
        ...(cwd && isInside(cwd, "/tmp") ? {} : { ":slash_tmp": "deny" }),
      }),
      // Codex re-runs its own executable inside the sandbox.
      ...(installRoot ? { [installRoot]: "read" } : {}),
      ...Object.fromEntries(policy === "read-only" ? [] : readOnly.map((file) => [file, "read"])),
    },
  };
}

/** The main repository's folder when `folder` is the top of a linked Git worktree. */
async function codexMainRepository(folder: string): Promise<string | undefined> {
  const pointer = path.join(folder, ".git");
  if (!(await stat(pointer).catch(() => undefined))?.isFile()) return undefined;
  const target = /^gitdir:(.+)$/m.exec(await readFile(pointer, "utf8").catch(() => ""))?.[1].trim();
  if (!target) return undefined;
  const admin = path.resolve(folder, target);
  // <main repository>/.git/worktrees/<name>
  const worktrees = path.dirname(await realpath(admin).catch(() => admin));
  return path.basename(worktrees) === "worktrees" ? path.dirname(path.dirname(worktrees)) : undefined;
}

/**
 * Codex's `projects` configuration for a turn in a folder the user does not trust. Left alone, Codex saves such a
 * folder as trusted with the first turn that may write, then starts the MCP servers of its `.codex/config.toml`.
 *
 * Codex looks up trust for each folder between the Git root and `cwd`, by real path, then for the Git root and the
 * main repository of a linked worktree. An entry it saved earlier for any one of them still counts unless that folder
 * is named here, so all of them are. The user's own configuration is not affected and nothing is written to it.
 */
export async function codexUntrustedProjects(cwd: string): Promise<Record<string, { trust_level: "untrusted" }>> {
  const folders = new Set<string>();
  let folder = await realpath(cwd).catch(() => path.resolve(cwd));
  for (;;) {
    folders.add(folder);
    const main = await codexMainRepository(folder);
    if (main) folders.add(main);
    const parent = path.dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return Object.fromEntries([...folders].map((item) => [item, { trust_level: "untrusted" as const }]));
}

/**
 * The native Codex executable behind a runtime process: the process itself, or a
 * descendant when a launcher such as npm's codex.js or a version manager shim started it.
 * Linux only; elsewhere, or when /proc says nothing, undefined.
 */
export async function codexNativeExecutable(pid: number | undefined, proc = "/proc"): Promise<string | undefined> {
  let level = pid ? [pid] : [];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const next: number[] = [];
    for (const id of level.slice(0, 16)) {
      const executable = await realpath(path.join(proc, String(id), "exe")).catch(() => undefined);
      if (executable && /^codex(?:-[a-z0-9_]+)*$/.test(path.basename(executable))) return executable;
      const children = await readFile(path.join(proc, String(id), "task", String(id), "children"), "utf8").catch(() => "");
      next.push(...children.split(/\s+/).filter((item) => /^\d+$/.test(item)).map(Number));
    }
    level = next;
  }
  return undefined;
}

/**
 * The folder Codex runs its sandbox helper from, given its native executable (or, when that
 * is unknown, the command on PATH): the npm platform package's `vendor/<target>` folder, the
 * npm package, or the executable's folder. Never the home folder or one of its parents, also
 * through a symlinked home, which would expose everything below it.
 */
export async function codexInstallRoot(executable: string, home = homedir()): Promise<string | undefined> {
  const real = await realpath(executable).catch(() => undefined);
  if (!real) return undefined;
  const folder = path.dirname(real);
  const marker = `${path.sep}node_modules${path.sep}@openai${path.sep}codex${path.sep}`;
  const at = real.lastIndexOf(marker);
  const root = path.basename(folder) === "bin" && path.basename(path.dirname(path.dirname(folder))) === "vendor" ? path.dirname(folder)
    : at >= 0 ? real.slice(0, at + marker.length - 1) : folder;
  const homes = [home, await realpath(home).catch(() => home)];
  return homes.some((candidate) => isInside(root, candidate)) ? undefined : root;
}

// Delegation reaches Codex as client-side dynamic tools, and permission profiles
// select Penguin's sandbox. Codex accepts both only after the client opts into its
// experimental API, so the opt-in is limited to turns that use one of them.
async function initialize(rpc: Awaited<ReturnType<typeof codexConnection>>, experimental = false) {
  await rpc.request("initialize", { clientInfo: { name: "code_penguin", title: "Code Penguin", version: VERSION },
    ...(experimental ? { capabilities: { experimentalApi: true } } : {}) });
  rpc.notify("initialized");
  const account = await rpc.request("account/read", { refreshToken: false });
  if (account.requiresOpenaiAuth === true && !account.account) throw new Error("Sign in with the official Codex CLI using codex login.");
}

/** The service tier Codex names "Fast". */
const CODEX_FAST_TIER = "priority";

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
    const fast = array(row.serviceTiers).map(object).find((tier) => string(tier.id) === CODEX_FAST_TIER);
    models.set(id, { inputModalities: Array.isArray(row.inputModalities) ? row.inputModalities.map(string) : undefined, id, name, defaultModel: row.isDefault === true, efforts,
      defaultEffort: efforts.includes(defaultEffort) ? defaultEffort : undefined,
      ...(fast ? { fast: { note: redactSecretsInString(string(fast.description)).slice(0, 200) || undefined } } : {}) });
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
  // Independent of trust: only opening a thread starts a project's servers and hooks, listing models does not.
  async models(cwd) {
    const rpc = await codexConnection(cwd);
    try {
      await initialize(rpc);
      return await modelList(rpc);
    } finally { rpc.stop(); }
  },
  async run(turn) {
    turn.signal.throwIfAborted();
    // Read Only and Workspace Write run under Penguin's permission profiles; Full Access keeps the legacy sandbox setting.
    const profile = turn.policy === "full-access" ? undefined : CODEX_PROFILES[turn.policy];
    const command = await codexCommand();
    // Commands under Workspace Write get a private temp folder instead of the shared /tmp.
    const privateTmp = turn.policy === "workspace-write" ? await mkdtemp(path.join(tmpdir(), "penguin-codex-")) : undefined;
    let rpc: Awaited<ReturnType<typeof codexConnection>>;
    try { rpc = await codexConnection(turn.cwd, command, privateTmp ? { TMPDIR: privateTmp } : undefined); }
    catch (error) {
      if (privateTmp) await rm(privateTmp, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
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
      // Permission profiles and dynamic tools are part of the experimental API.
      await initialize(rpc, Boolean(turn.orchestrator) || Boolean(profile));
      // The app server answered, so its native executable is running and can be found.
      const installRoot = profile ? await codexInstallRoot(await codexNativeExecutable(rpc.pid) ?? command) : undefined;
      let effort: string | undefined;
      let fast = false;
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
          fast = Boolean(turn.selection?.fast && selected.fast);
          if (turn.selection?.fast && !fast) {
            turn.onEvent({ type: "notice", name: "log", data: "Codex does not offer Fast mode for this model. This message runs at standard speed." });
          }
        }
      }
      turn.signal.throwIfAborted();
      // Keep approvals off during thread setup. Enable interactive requests only
      // for an identified turn after validating the returned sandbox.
      const trust = turn.trusted === true ? {} : { projects: await codexUntrustedProjects(turn.cwd) };
      const sessionOptions = { cwd: turn.cwd,
        ...(profile && turn.policy !== "full-access"
          ? { permissions: profile, runtimeWorkspaceRoots: [turn.cwd],
            config: { ...trust, permissions: { [profile]: codexPermissionProfile(turn.policy, { installRoot, cwd: turn.cwd,
              ...(turn.policy === "workspace-write" ? { readOnly: gitExecutionPaths(turn.cwd) } : {}) }) } } }
          : { sandbox: "danger-full-access", ...(trust.projects ? { config: trust } : {}) }),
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
      if (profile) {
        if (string(object(opened.activePermissionProfile).id) !== profile) {
          throw new Error("Codex did not confirm Penguin's permission profile. Update Codex and try again. The prompt was not sent.");
        }
        // The profile's workspace is the one Penguin passed, possibly with symbolic links resolved.
        const workspace = new Set([turn.cwd, await realpath(turn.cwd).catch(() => turn.cwd)]);
        const roots = array(opened.runtimeWorkspaceRoots).map(string);
        if (!roots.length || roots.some((root) => !workspace.has(root))) {
          throw new Error("Codex returned a different workspace root. The prompt was not sent.");
        }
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
      const started = await rpc.request("turn/start", {
        threadId, ...(profile ? { permissions: profile } : { sandboxPolicy: { type: "dangerFullAccess" } }),
        approvalPolicy: turn.policy === "full-access" ? "never" : "on-request",
        input: userInput, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        // For this message only: switching Fast mode off leaves nothing behind in the thread.
        ...(fast ? { serviceTierForTurn: CODEX_FAST_TIER } : {}),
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
      if (privateTmp) await rm(privateTmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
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
