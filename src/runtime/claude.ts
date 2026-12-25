// Claude Code (`claude -p` with stream-json input and output) as an external runtime.
//
// Each turn starts one CLI process: `--session-id <uuid>` for a new session or
// `--resume <uuid>` for a saved one (never a bare `--resume` or `--continue`).
// Restricted policies route every permission prompt to Penguin through the
// `can_use_tool` control request (`--permission-prompt-tool stdio`).
//
// Delegation (src/desktop/orchestrator.ts) reaches Claude Code as an HTTP MCP
// server in a private temporary `--mcp-config` file, so the per-run bearer
// token never appears in argv. The file is removed when the turn ends.
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readAttachedImage } from "../llm/images.js";
import { redactSecretsInString } from "../sessions/index.js";
import { claudeCapabilities } from "./capabilities.js";
import { defineRuntime, type PathAccess, type RuntimeModel, type RuntimeOrchestratorMcp, type RuntimePolicy, type RuntimeTerminal,
  type RuntimeTurn } from "./agent.js";
import { inside } from "./acp.js";
import { ClaudeControlError, claudeTransport, type ClaudeTransport } from "./claude-protocol.js";
import { CLAUDE_SIGN_IN, claudeStream, claudeTerminal } from "./claude-stream.js";
import { isRunTool, ORCHESTRATOR_MCP_NAME, orchestratorHint } from "./orchestrator-tools.js";
import { array, object, runtimeAbort, runtimeExecutable, string, type RpcObject } from "./rpc.js";

export const CLAUDE_MODEL_PROBE = Object.freeze({ timeoutMs: 20_000, fastCheckMs: 700, cacheMs: 60_000, maxEntries: 32 });
/** Time for the follow-up turn to start once background work is done, and the limit of an Ultracode turn. */
export const CLAUDE_BACKGROUND = { settleMs: 10_000, ultracodeMs: 2 * 60 * 60_000 };
const BASE_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ID = /^[\w.:@/[\]-]{1,200}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,20}$/;

/** Tools a Read Only session may use (inside the workspace). */
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "TodoWrite", "TodoRead", "Task", "Agent", "ToolSearch"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PATH_FIELDS = ["file_path", "path", "notebook_path", "cwd"] as const;

/**
 * CLI flags for the permission policy. `penguinShell`: commands go through
 * Penguin's sandboxed shell tool, so Claude Code's own Bash, which runs without
 * an OS sandbox, is turned off.
 */
export function claudePermissionArgs(policy: RuntimePolicy, penguinShell = false): string[] {
  if (policy === "full-access") return ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"];
  // Reads inside the working directory need no prompt in either mode. Everything
  // else asks Penguin, which checks paths and the policy (claudePermission).
  return policy === "read-only"
    ? ["--permission-mode", "plan", "--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit,Bash", "--permission-prompt-tool", "stdio"]
    : ["--permission-mode", "default", ...(penguinShell ? ["--disallowedTools", "Bash"] : []), "--permission-prompt-tool", "stdio"];
}

/** Whether the turn's orchestrator server offers Penguin's sandboxed shell. */
export function offersPenguinShell(orchestrator: RuntimeOrchestratorMcp | undefined): boolean {
  return claudeOrchestratorTools(orchestrator).includes(`mcp__${ORCHESTRATOR_MCP_NAME}__shell`);
}

/** Claude Code's names for the delegation tools of a turn's orchestrator server. */
export function claudeOrchestratorTools(orchestrator: RuntimeOrchestratorMcp | undefined): string[] {
  if (!orchestrator || orchestrator.name !== ORCHESTRATOR_MCP_NAME) return [];
  return orchestrator.toolNames.filter((tool) => isRunTool(tool)).map((tool) => `mcp__${orchestrator.name}__${tool}`);
}

const CLAUDE_FAST_NOTE = "Billed as usage credits, not covered by your Claude plan.";

/** Why this account cannot use Fast mode now, or undefined. Claude Code states a reason with `fast_mode_state: "off"`. */
function claudeFastUnavailable(frame: RpcObject): string | undefined {
  const reason = string(frame.fast_mode_disabled_reason);
  if (!reason || string(frame.fast_mode_state) !== "off" || reason === "sdk_opt_in_required") return undefined;
  return reason === "extra_usage_disabled" ? "Needs usage credits, which are off for this Claude account (claude.ai, Settings, Usage)."
    : "Claude Code reports that Fast mode is not available for this account.";
}

/** Ultracode starts agents that work on their own, so it stays off where nothing may be changed. */
function usesUltracode(turn: Pick<RuntimeTurn, "policy" | "selection">): boolean {
  return turn.selection?.ultracode === true && turn.policy !== "read-only";
}

/** Settings for this process only. Claude Code never writes them to the user's settings files. */
function claudeModeArgs(turn: Pick<RuntimeTurn, "policy" | "selection">): string[] {
  const settings = { ...(turn.selection?.fast ? { fastMode: true } : {}),
    // Some plans keep workflows off until they are enabled; Ultracode needs them.
    ...(usesUltracode(turn) ? { ultracode: true, enableWorkflows: true } : {}) };
  return Object.keys(settings).length ? ["--settings", JSON.stringify(settings)] : [];
}

/**
 * Claude Code starts a project's hooks and `.mcp.json` servers on its own, for a model list as well as for a turn.
 * Without trust it loads the user's own settings only, which also leaves out the project's CLAUDE.md and skills.
 */
function claudeSourceArgs(trusted: boolean | undefined): string[] {
  return trusted === true ? [] : ["--setting-sources", "user"];
}

/** The full argument list for one turn. `mcpConfig` is the delegation server file (see writeMcpConfig). */
export function claudeArgs(turn: Pick<RuntimeTurn, "policy" | "selection" | "orchestratorMcp" | "trusted">, session: { id: string; resume: boolean },
  mcpConfig?: string): string[] {
  const model = turn.selection?.model;
  const effort = turn.selection?.effort;
  if (model && model !== "default" && !MODEL_ID.test(model)) throw new Error("Choose a valid Claude Code model.");
  if (effort && effort !== "default" && !EFFORT.test(effort)) throw new Error("Choose a valid Claude Code reasoning effort.");
  if (!UUID.test(session.id)) throw new Error("Invalid saved Claude Code session.");
  const allowedOrchestratorTools = claudeOrchestratorTools(turn.orchestratorMcp);
  return [...BASE_ARGS, "--include-partial-messages",
    ...(session.resume ? ["--resume", session.id] : ["--session-id", session.id]),
    ...(model && model !== "default" ? ["--model", model] : []),
    ...(effort && effort !== "default" ? ["--effort", effort] : []),
    ...claudeSourceArgs(turn.trusted),
    ...claudeModeArgs(turn),
    ...claudePermissionArgs(turn.policy, offersPenguinShell(turn.orchestratorMcp)),
    ...(mcpConfig && allowedOrchestratorTools.length
      ? ["--mcp-config", mcpConfig, "--allowedTools", allowedOrchestratorTools.join(",")] : [])];
}

/**
 * Write the delegation server for one turn into a new private directory
 * (0700, file 0600). The caller removes the directory when the turn ends.
 */
export async function writeMcpConfig(orchestrator: RuntimeOrchestratorMcp): Promise<{ directory: string; file: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "penguin-claude-mcp-"));
  const file = path.join(directory, "mcp.json");
  try {
    await writeFile(file, JSON.stringify({ mcpServers: { [orchestrator.name]: { type: "http", url: orchestrator.url,
      headers: { Authorization: `Bearer ${orchestrator.token}` } } } }), { mode: 0o600, flag: "wx" });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return { directory, file };
}

/**
 * Decide a `can_use_tool` request. Fails closed: anything the policy does not
 * clearly permit is denied or needs an explicit `turn.approve`.
 */
export async function claudePermission(turn: Pick<RuntimeTurn, "cwd" | "policy" | "signal" | "canEdit" | "approve" | "orchestratorMcp" | "selection">,
  request: RpcObject): Promise<RpcObject> {
  const name = string(request.tool_name);
  const input = object(request.input);
  const deny = (message: string) => ({ behavior: "deny", message });
  const allow = { behavior: "allow", updatedInput: input };
  if (turn.signal.aborted) return { ...deny("The turn was stopped."), interrupt: true };
  if (turn.policy === "full-access") return allow;
  // Delegation runs the delegate under this session's own policy; only these exact tool names qualify.
  if (claudeOrchestratorTools(turn.orchestratorMcp).includes(name)) return allow;
  if (input.dangerouslyDisableSandbox === true) return deny("Penguin does not allow sandbox escapes in this session.");
  if (request.blocked_path !== undefined && request.blocked_path !== null && typeof request.blocked_path !== "string") {
    return deny("Penguin only allows access inside the workspace in this session.");
  }
  const rawPaths = [...PATH_FIELDS.map((field) => input[field]), request.blocked_path]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (rawPaths.some((value) => value.startsWith("~"))) {
    return deny("Penguin only allows access inside the workspace in this session.");
  }
  const paths = rawPaths.map((value) => path.resolve(turn.cwd, value));
  const realCwd = await realpath(turn.cwd).catch(() => path.resolve(turn.cwd));
  const permitted = async (access: PathAccess) => (await Promise.all(paths.map(async (file) =>
    (inside(turn.cwd, file) || inside(realCwd, file)) && await turn.canEdit(file, access)))).every(Boolean);
  if (!await permitted("read")) return deny("Penguin only allows access inside the workspace in this session.");
  // A command names its working directory only, and asks below. Any other tool that is not known to read may write there.
  if (!READ_TOOLS.has(name) && name !== "Bash" && !await permitted("write")) {
    return deny("Penguin protects Git metadata, hooks and included Git configuration in this session. Only the user can change them.");
  }
  if (name === "Glob" && typeof input.pattern === "string" &&
      (input.pattern.startsWith("/") || input.pattern.startsWith("~") || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(input.pattern))) {
    return deny("Penguin only allows access inside the workspace in this session.");
  }
  const ask = async (reason: string) => await turn.approve({ turn: 1, tool: name || "Claude Code tool", reason,
    args: { input, ...(paths.length ? { paths } : {}) } }) && !turn.signal.aborted ? allow : deny("The user declined this operation.");
  if (name === "Task" || name === "Agent") {
    const hasMode = input.mode !== undefined;
    const mode = typeof input.mode === "string" ? input.mode : undefined;
    const isolated = input.isolation !== undefined && input.isolation !== false;
    if (hasMode && !mode) return deny("Penguin does not allow a helper agent to relax this session's permissions.");
    if (turn.policy === "read-only") {
      if ((mode !== undefined && mode !== "plan") || isolated) return deny("This session is read-only.");
    } else if (mode !== undefined && mode !== "default" && mode !== "plan") {
      return deny("Penguin does not allow a helper agent to relax this session's permissions.");
    } else if (isolated) {
      return ask("Allow this helper agent to run in an isolated worktree?");
    }
  }
  if (turn.policy === "read-only") {
    if (READ_TOOLS.has(name)) return allow;
    if (name === "WebFetch" || name === "WebSearch") return ask("Allow this network request once?");
    return deny("This session is read-only.");
  }
  // Ultracode was switched on for this chat: starting a workflow needs no prompt, and every tool call of its agents
  // comes back here. A saved workflow or one that asks for isolated worktrees is still shown first.
  if (name === "Workflow" && usesUltracode(turn) && typeof input.script === "string" && input.name === undefined &&
      input.scriptPath === undefined && !/\bisolation\b/.test(input.script)) return allow;
  if (EDIT_TOOLS.has(name)) return paths.length ? allow : deny("Penguin could not verify the file this tool changes.");
  if (READ_TOOLS.has(name)) return allow;
  if (name === "Bash" && offersPenguinShell(turn.orchestratorMcp)) {
    return deny("Your built-in shell is off in this session. Run the command with the penguin_orchestrator shell tool.");
  }
  if (name === "Bash") return ask("Allow this shell command once? A shell command is not limited to the workspace.");
  return ask("Allow this operation once?");
}

async function claudeCommand() {
  const command = await runtimeExecutable("claude", [".claude/local"]);
  if (!command) throw new Error("Install Claude Code and restart Code Penguin.");
  return command;
}

/** Map the `initialize` response's `models` list to runtime models. */
export function claudeModels(response: RpcObject): RuntimeModel[] {
  const rows = array(response.models).map(object);
  const unavailable = claudeFastUnavailable(response);
  const modes = (row: RpcObject) => ({
    ...(row.supportsFastMode === true ? { fast: { note: CLAUDE_FAST_NOTE, ...(unavailable ? { unavailable } : {}) } } : {}),
    // Ultracode needs a model that offers the xhigh level.
    ...(array(row.supportedEffortLevels).includes("xhigh") ? { ultracode: true } : {}) });
  const fallback = rows.find((row) => string(row.value) === "default");
  const resolvedDefault = string(fallback?.resolvedModel);
  const models = new Map<string, RuntimeModel>();
  for (const row of rows.slice(0, 60)) {
    const id = string(row.value).trim();
    if (!id || id === "default" || !MODEL_ID.test(id) || redactSecretsInString(id) !== id) continue;
    const efforts = [...new Set(array(row.supportedEffortLevels).map(string).filter((effort) => EFFORT.test(effort) && effort !== "default"))];
    models.set(id, { id, name: redactSecretsInString(string(row.displayName)).slice(0, 100) || id, defaultModel: false, efforts, ...modes(row) });
  }
  // The "default" row is the CLI's own choice: mark the model it resolves to.
  const match = resolvedDefault ? [...models.values()].find(({ id }) =>
    string(rows.find((row) => string(row.value) === id)?.resolvedModel) === resolvedDefault) : undefined;
  if (match) match.defaultModel = true;
  else if (fallback) {
    const efforts = [...new Set(array(fallback.supportedEffortLevels).map(string).filter((effort) => EFFORT.test(effort)))];
    return [{ id: "default", name: redactSecretsInString(string(fallback.displayName)).slice(0, 100) || "Default", defaultModel: true, efforts,
      ...modes(fallback) },
      ...models.values()];
  }
  return [...models.values()];
}

const modelCache = new Map<string, { at: number; models: RuntimeModel[] }>();
const modelProbes = new Map<string, Promise<RuntimeModel[]>>();

/** Test hook: forget cached catalogs. */
export function resetClaudeModelCache() {
  modelCache.clear();
  modelProbes.clear();
}

/** One `initialize` control request, no prompt, then close. Failures are not cached. */
async function probeModels(cwd: string, trusted: boolean): Promise<RuntimeModel[]> {
  // Asking with Fast mode on makes the CLI report whether the account may use it. No prompt is sent, so nothing is billed.
  const transport = claudeTransport({ command: await claudeCommand(), cwd,
    args: [...BASE_ARGS, ...claudeSourceArgs(trusted), "--settings", '{"fastMode":true}'] });
  try {
    const disconnected = new Promise<never>((_resolve, reject) => transport.disconnected(reject));
    let response = await Promise.race([transport.request("initialize", {}, CLAUDE_MODEL_PROBE.timeoutMs), disconnected]);
    if (response.account === null) throw new Error(CLAUDE_SIGN_IN);
    // The CLI answers before it has checked the account's usage credits and says "on" until then.
    for (let retry = 0; retry < 2 && response.fast_mode_state === "on"; retry++) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, CLAUDE_MODEL_PROBE.fastCheckMs)), disconnected]);
      const checked = await transport.request("initialize", {}, 3000).catch(() => undefined);
      if (!checked || !array(checked.models).length) break;
      response = checked;
    }
    return claudeModels(response);
  } catch (error) {
    if (error instanceof ClaudeControlError && /log ?in|auth|api key/i.test(error.detail)) throw new Error(CLAUDE_SIGN_IN);
    throw error;
  } finally {
    transport.stop();
  }
}

async function catalogModels(cwd: string, trusted: boolean): Promise<RuntimeModel[]> {
  // A project's settings can change the list, so a trusted and an untrusted answer never stand in for each other.
  const key = `${trusted ? "trusted" : "untrusted"}:${cwd}`;
  const cached = modelCache.get(key);
  if (cached && Date.now() - cached.at < CLAUDE_MODEL_PROBE.cacheMs) return cached.models;
  let pending = modelProbes.get(key);
  if (!pending) {
    pending = probeModels(cwd, trusted).then((models) => {
      modelCache.delete(key);
      modelCache.set(key, { at: Date.now(), models });
      while (modelCache.size > CLAUDE_MODEL_PROBE.maxEntries) modelCache.delete(modelCache.keys().next().value!);
      return models;
    }).finally(() => modelProbes.delete(key));
    modelProbes.set(key, pending);
  }
  return pending;
}

async function userMessage(turn: RuntimeTurn) {
  const content: RpcObject[] = [{ type: "text", text: turn.prompt }];
  for (const skill of turn.skills ?? []) content.push({ type: "text", text: `Selected skill: ${skill.name}\n${skill.instructions}` });
  if (turn.preferences) content.push({ type: "text", text: turn.preferences });
  if (turn.orchestratorMcp) content.push({ type: "text", text: orchestratorHint(turn.orchestratorMcp.toolNames) });
  let bytesLeft = 20 * 1024 * 1024;
  for (const attachment of turn.attachments) {
    const image = await readAttachedImage(attachment, bytesLeft);
    if (!image) continue;
    bytesLeft -= image.bytes.length;
    content.push({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.bytes.toString("base64") } });
  }
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" };
}

/** Answer CLI control requests other than `can_use_tool`. Unknown requests fail closed. */
async function controlRequest(turn: RuntimeTurn, request: RpcObject, active: () => boolean): Promise<RpcObject> {
  const subtype = string(request.subtype);
  if (subtype === "can_use_tool") {
    if (!active()) return { behavior: "deny", message: "The turn is no longer active.", interrupt: true };
    return claudePermission(turn, request);
  }
  if (subtype === "elicitation" || subtype === "request_user_dialog") {
    const mode = string(request.mode) || "form";
    const reply = active() && turn.interact ? await turn.interact({ kind: "elicitation", tool: "Claude Code MCP elicitation",
      args: { serverName: request.mcp_server_name ?? request.server_name, mode, requestedSchema: request.requested_schema ?? request.schema,
        url: request.url }, reason: string(request.message) || string(request.title), turn: 1 }).catch(() => undefined) : undefined;
    const accepted = reply && reply.allow && active() && (mode === "url" || reply.content !== undefined);
    if (!accepted) return { action: turn.signal.aborted ? "cancel" : "decline" };
    return mode === "url" ? { action: "accept" } : { action: "accept", content: reply.content };
  }
  turn.onEvent({ type: "notice", name: "log", data: "Claude Code requested an unsupported client operation. No access was granted." });
  throw new Error("Unsupported control request.");
}

async function runClaude(turn: RuntimeTurn): Promise<RuntimeTerminal | void> {
  turn.signal.throwIfAborted();
  const resume = Boolean(turn.threadId);
  const id = turn.threadId ?? randomUUID();
  claudeArgs(turn, { id, resume });
  const config = turn.orchestratorMcp ? await writeMcpConfig(turn.orchestratorMcp) : undefined;
  try { return await runClaudeTurn(turn, id, resume, config?.file); }
  finally { if (config) await rm(config.directory, { recursive: true, force: true }).catch(() => undefined); }
}

async function runClaudeTurn(turn: RuntimeTurn, id: string, resume: boolean, mcpConfig: string | undefined): Promise<RuntimeTerminal | void> {
  const args = claudeArgs(turn, { id, resume }, mcpConfig);
  const workspace = await realpath(turn.cwd).catch(() => path.resolve(turn.cwd));
  const transport: ClaudeTransport = claudeTransport({ command: await claudeCommand(), args, cwd: turn.cwd });
  let prompting = true;
  let opened = false;
  let settled = false;
  let finish!: (value: { result?: RpcObject; error?: Error }) => void;
  const done = new Promise<{ result?: RpcObject; error?: Error }>((resolve) => { finish = resolve; });
  const end = (value: { result?: RpcObject; error?: Error }) => {
    if (settled) return;
    settled = true;
    finish(value);
  };
  const active = () => prompting && !turn.signal.aborted;
  const stream = claudeStream(turn.onEvent);
  const ultracode = usesUltracode(turn);
  if (turn.selection?.ultracode && !ultracode) {
    turn.onEvent({ type: "notice", name: "log", data: "Ultracode stays off under Read Only." });
  }
  // A workflow or background agent outlives the first result: Claude Code then starts another turn with its outcome.
  // Ending at the first result would kill that work, so the result is held until nothing runs.
  let background = 0;
  let held: RpcObject | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  // Frames are handled in order; the init frame waits for the session to be saved.
  let queue = Promise.resolve();
  transport.frames((frame) => {
    queue = queue.then(async () => {
      if (settled) return;
      const { init, result, background: running } = stream.frame(frame);
      if (running !== undefined) {
        background = running;
        clearTimeout(settle);
        if (held && !background) {
          settle = setTimeout(() => end({ result: held }), CLAUDE_BACKGROUND.settleMs);
          settle.unref();
        }
      }
      if (init) {
        clearTimeout(settle);
        const cwd = string(init.cwd);
        if (string(init.session_id) !== id) throw new Error("Claude Code did not open the requested session.");
        if (cwd && !inside(turn.cwd, cwd) && !inside(workspace, cwd)) throw new Error("Claude Code returned a different workspace.");
        if (!opened) {
          opened = true;
          await turn.onThread(id);
          const unavailable = turn.selection?.fast ? claudeFastUnavailable(init) : undefined;
          if (unavailable) turn.onEvent({ type: "notice", name: "log", data: `Fast mode is off: ${unavailable}` });
          if (ultracode && Array.isArray(init.tools) && !init.tools.includes("Workflow")) {
            turn.onEvent({ type: "notice", name: "log", data: "Ultracode is off: Claude Code offers no workflows in this session." });
          }
        }
      }
      if (result) {
        if (background && claudeTerminal(result).state === "completed") held = result;
        else end({ result });
      }
    }).catch((error: unknown) => end({ error: error instanceof Error ? error : new Error(String(error)) }));
  });
  transport.controls((request) => controlRequest(turn, request, active));
  transport.disconnected((error) => { prompting = false; end({ error }); });
  const stopAbort = runtimeAbort(turn.signal, () => {
    // Pending permission prompts are denied first, then the turn is interrupted.
    prompting = false;
    // Only background work is left: there is no turn to interrupt, and closing the process stops it.
    if (held) end({ result: held });
    transport.settlePending((request) => request.subtype === "can_use_tool"
      ? { behavior: "deny", message: "The turn was stopped.", interrupt: true }
      : request.subtype === "elicitation" || request.subtype === "request_user_dialog" ? { action: "cancel" } : undefined);
    void transport.request("interrupt", {}, 2500).catch(() => transport.signal("SIGINT"));
  }, () => transport.stop());
  const deadline = setTimeout(() => {
    end({ error: new Error(`Claude Code did not complete the turn within ${ultracode ? "2 hours" : "30 minutes"}. Reopen this chat to resume.`) });
  }, ultracode ? CLAUDE_BACKGROUND.ultracodeMs : 30 * 60_000);
  deadline.unref();
  try {
    transport.send(await userMessage(turn));
    const outcome = await done;
    prompting = false;
    if (turn.signal.aborted) return { state: "cancelled", code: 0 };
    if (outcome.error) throw outcome.error;
    const terminal = claudeTerminal(outcome.result!);
    if (!opened && terminal.state === "completed") throw new Error("Claude Code did not report its session.");
    await transport.finish().catch(() => undefined);
    return terminal;
  } finally {
    prompting = false;
    stream.end(turn.signal.aborted);
    clearTimeout(deadline);
    clearTimeout(settle);
    stopAbort();
    transport.stop();
  }
}

export const claudeRuntime = defineRuntime({
  features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false },
  session: "vendor", modelSource: "catalog", mcp: "vendor", steering: false, steeringMode: null, capabilities: claudeCapabilities,
  id: "claude",
  label: "Claude Code",
  command: "claude",
  searchDirectories: [".claude/local"],
  loginCommand: "claude auth login",
  async models(cwd, context) {
    return catalogModels(cwd, context?.trusted === true);
  },
  run: runClaude,
});
