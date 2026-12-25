import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import { loadConfig } from "../config/index.js";
import { defaultModelFor } from "../llm/provider.js";
import { activateProject, legacyProjectId, loadProjectRegistry, projectNameForWorkspace, updateProjectRegistry } from "../projects/index.js";
import {
  appendSessionEvent, chatSettings, createSession, deleteSession, listSessions, loadSession, redactSecretsInString, renameSession, sessionHistoryActions,
  type Session,
} from "../sessions/index.js";
import { selectedSessionEvents } from "../sessions/variants.js";
import { withFileLock } from "../util/fileLock.js";
import { claimSessionRun, sessionRunOwner } from "./sessionRunLease.js";
import { ApplicationProviders, parseModelSelection } from "./providers.js";
import { createSessionActions } from "./sessionActions.js";
import { MAX_TUI_LINE_BYTES, parseTuiRequest, TUI_PROTOCOL_VERSION, type TuiResponse } from "../tui/protocol.js";
import type { MainOptions } from "../cli.js";

type InvokeMain = (options: MainOptions) => Promise<number>;
type Input = NodeJS.ReadableStream & { isTTY?: boolean };
type Output = NodeJS.WritableStream & { isTTY?: boolean };
interface ActiveRun { controller: AbortController; task: Promise<void> }
interface RunState { runId: string; operationId: string; sessionId: string; status: "running" | "complete" | "failed" | "aborted" | "interrupted"; error?: string; updatedAt: string }

const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });

export async function runApplicationHost(options: {
  stdin: Input; stdout: Output; stderr: Output; cwd: string; env: NodeJS.ProcessEnv; penguinHome: string;
}, invokeMain: InvokeMain): Promise<number> {
  const { stdin, stdout, cwd, env, penguinHome } = options;
  const trustProject = /^(?:1|true|yes)$/i.test(env.PENGUIN_TRUST_PROJECT ?? "");
  const providers = new ApplicationProviders(penguinHome, env);
  const actions = createSessionActions({ penguinHome, cwd, env, invokeMain });
  const temporarySelections = new Map<string, ReturnType<typeof parseModelSelection>>();
  const input = createInterface({ input: stdin, crlfDelay: Infinity });
  const activeRuns = new Map<string, ActiveRun>();
  const approvals = new Map<string, (approved: boolean) => void>();
  let closed = false;
  const send = (message: TuiResponse) => {
    if (!closed) stdout.write(JSON.stringify(message) + "\n");
  };
  const event = (name: string, data: unknown, runId?: string) =>
    send({ type: "event", event: name, data: runId ? { runId, value: data } : data });
  const runsDir = path.join(penguinHome, "runs");
  const operationFile = (operationId: string) => path.join(runsDir, "operations", operationId + ".json");
  const readRunState = async (file: string): Promise<RunState | undefined> => {
    try { return JSON.parse(await fs.readFile(file, "utf8")) as RunState; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const writeRunState = async (file: string, state: RunState) => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + ".tmp." + randomUUID();
    await fs.writeFile(temp, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  };
  const sessionByPayload = async (payload: Record<string, unknown>) => {
    if (typeof payload.sessionId !== "string") throw new Error("A session ID is required.");
    return loadSession({ id: payload.sessionId, penguinHome });
  };
  const projectConfig = async (payload: Record<string, unknown>, session?: Session) => {
    const { projects, activeProjectId } = await loadProjectRegistry(penguinHome);
    const project = projects.find((item) => session
      ? session.projectId ? item.id === session.projectId : item.workspace === session.workspace
      : item.id === (payload.projectId ?? activeProjectId));
    const workspace = project?.workspace ?? session?.workspace ?? cwd;
    return loadConfig({ penguinHome, workspace, env, trustProject });
  };
  const handle = async (request: ReturnType<typeof parseTuiRequest>) => {
    const payload = request.payload ?? {};
    try {
      let data: unknown;
      switch (request.type) {
        case "hello":
          data = { version: TUI_PROTOCOL_VERSION };
          break;
        case "init": {
          let registry = await loadProjectRegistry(penguinHome);
          if (!registry.projects.length) {
            const workspace = path.resolve(cwd);
            const project = { id: legacyProjectId(workspace), name: projectNameForWorkspace(workspace), workspace, sources: [] };
            registry = (await updateProjectRegistry(penguinHome, (current) => {
              if (!current.projects.length) {
                current.projects = [project];
                current.activeProjectId = project.id;
              }
            })).registry;
          }
          const activeProject = registry.projects.find((item) => item.id === registry.activeProjectId);
          const config = await loadConfig({ penguinHome, workspace: activeProject?.workspace ?? cwd, env, trustProject });
          data = { version: TUI_PROTOCOL_VERSION, projects: registry.projects, activeProjectId: registry.activeProjectId,
            provider: config.model?.provider ?? "openai-compatible", model: config.model?.name ?? defaultModelFor(config.model?.provider ?? "openai-compatible") };
          break;
        }
        case "listSessions": {
          const projectId = typeof payload.projectId === "string" ? payload.projectId : undefined;
          const { projects } = await loadProjectRegistry(penguinHome);
          // The terminal UI starts this process with its own stderr, so a warning would draw over the screen.
          data = await listSessions({ penguinHome, projectId, projects, warnCorrupt: false });
          break;
        }
        case "loadSession": {
          const session = await sessionByPayload(payload);
          const config = await projectConfig(payload, session);
          data = { ...session, ...sessionHistoryActions(session.events), events: selectedSessionEvents(session.events).map(({ event }) => event), modelSelection: temporarySelections.get(session.id) ?? chatSettings(session.events).model ?? {
            provider: config.model?.provider ?? "openai-compatible", model: config.model?.name ?? session.model,
          } };
          break;
        }
        case "providerCatalog":
          data = await providers.catalog(await projectConfig(payload));
          break;
        case "providerConnect":
          data = await providers.connect(await projectConfig(payload), payload);
          break;
        case "selectModel": {
          const session = payload.sessionId ? await sessionByPayload(payload) : undefined;
          const config = await projectConfig(payload, session);
          const model = parseModelSelection(payload);
          await providers.target(config, model).resolve();
          if (session) {
            const lease = await claimSessionRun(penguinHome, session.id, randomUUID());
            if (!lease.acquired) throw new Error("Stop the current run before changing its model.");
            try {
              if (providers.isTemporary(model)) temporarySelections.set(session.id, model);
              else {
                await appendSessionEvent(session, { type: "meta", chatSettings: { model } });
                temporarySelections.delete(session.id);
              }
            }
            finally { await lease.release(); }
          }
          data = model;
          break;
        }
        case "sessionUndo": case "sessionRedo": case "sessionCompact": case "sessionUsage": case "sessionExport":
        case "agents": case "mcp": case "permissions": case "settings": case "status":
          data = await actions.execute(request.type, payload);
          break;
        case "renameSession": {
          const session = await sessionByPayload(payload);
          if (typeof payload.title !== "string" || !payload.title.trim() || payload.title.length > 100) throw new Error("Enter a session title of 1–100 characters.");
          await renameSession(session, payload.title.trim());
          data = { id: session.id, title: payload.title.trim() };
          break;
        }
        case "deleteSession": {
          const id = String(payload.sessionId ?? "");
          const lease = await claimSessionRun(penguinHome, id, randomUUID());
          if (!lease.acquired) throw new Error("This session already has an active run.");
          try { await deleteSession({ id, penguinHome }); temporarySelections.delete(id); }
          finally { await lease.release(); }
          data = { deleted: true };
          break;
        }
        case "activateProject":
          if (typeof payload.projectId !== "string") throw new Error("A project ID is required.");
          data = await activateProject(penguinHome, payload.projectId);
          break;
        case "approval": {
          const approvalId = payload.approvalId;
          if (typeof approvalId !== "string" || typeof payload.approved !== "boolean") throw new Error("Invalid approval response.");
          const resolve = approvals.get(approvalId);
          if (!resolve) throw new Error("This approval is no longer pending.");
          approvals.delete(approvalId);
          resolve(payload.approved);
          data = { resolved: true };
          break;
        }
        case "abortRun": {
          if (typeof payload.runId !== "string") throw new Error("A run ID is required.");
          const run = activeRuns.get(payload.runId);
          if (run) run.controller.abort();
          data = { aborted: Boolean(run), runId: payload.runId };
          break;
        }
        case "startRun": {
          const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
          const operationId = typeof payload.operationId === "string" && /^[a-z0-9-]{8,80}$/i.test(payload.operationId)
            ? payload.operationId : "";
          const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
          if (!operationId || !prompt.trim() || prompt.length > 64_000) throw new Error("A valid operation ID and prompt are required.");
          const agent = payload.agent;
          if (agent !== undefined && (typeof agent !== "string" || !(await actions.agents()).some(({ name }) => name === agent))) {
            throw new Error("Unknown agent. Choose an available agent from /agents.");
          }
          const runId = randomUUID();
          const opFile = operationFile(operationId);
          const decision = await withFileLock(opFile + ".lock", async () => {
            const previousOperation = await readRunState(opFile);
            if (previousOperation) {
              if (previousOperation.status === "running") {
                if (await sessionRunOwner(penguinHome, previousOperation.sessionId) === previousOperation.runId) {
                  return { kind: "active", state: previousOperation } as const;
                }
                previousOperation.status = "interrupted";
                previousOperation.updatedAt = new Date().toISOString();
                await writeRunState(opFile, previousOperation);
              }
              return { kind: "duplicate", state: previousOperation } as const;
            }
            const session = sessionId
              ? await loadSession({ id: sessionId, penguinHome })
              : await createFromProject(payload.projectId, payload.model);
            const lease = await claimSessionRun(penguinHome, session.id, runId);
            if (!lease.acquired) {
              return { kind: "active", state: { runId: lease.runId, sessionId: session.id, status: "running" } } as const;
            }
            const state: RunState = { runId, operationId, sessionId: session.id, status: "running", updatedAt: new Date().toISOString() };
            try {
              await writeRunState(opFile, state);
            } catch (error) {
              await lease.release();
              throw error;
            }
            return { kind: "start", state, session, lease } as const;
          });
          if (decision.kind !== "start") {
            const { runId, sessionId, status } = decision.state;
            send({ id: request.id, type: "result", data: { runId, sessionId, status,
              alreadyRunning: decision.kind === "active", duplicate: decision.kind === "duplicate" } });
            return;
          }
          const { session: runSession, lease, state } = decision;
          const controller = new AbortController();
          const current: ActiveRun = { controller, task: Promise.resolve() };
          activeRuns.set(runId, current);
          send({ id: request.id, type: "result", data: { runId, sessionId: runSession.id, status: "running" } });
          current.task = (async () => {
            let status: RunState["status"] = "complete";
            let errorMessage: string | undefined;
            let diagnostics = "";
            const runStderr = new Writable({ write(chunk, _encoding, callback) {
              diagnostics = (diagnostics + String(chunk)).slice(-8192);
              callback();
            } });
            try {
              if (closed) controller.abort();
              controller.signal.throwIfAborted();
              const { projects } = await loadProjectRegistry(penguinHome);
              const project = projects.find((item) => runSession.projectId
                ? item.id === runSession.projectId : item.workspace === runSession.workspace);
              const runWorkspace = project?.workspace ?? runSession.workspace;
              const savedModel = chatSettings(runSession.events).model;
              const rawSelection = payload.provider !== undefined ? payload : temporarySelections.get(runSession.id) ?? savedModel;
              const chosen = rawSelection ? parseModelSelection(rawSelection) : undefined;
              const config = chosen ? await projectConfig(payload, runSession) : undefined;
              const providerTarget = chosen && config ? providers.target(config, chosen) : undefined;
              if (chosen && config) {
                if (providers.isTemporary(chosen)) temporarySelections.set(runSession.id, chosen);
                else {
                  temporarySelections.delete(runSession.id);
                  if (savedModel?.provider !== chosen.provider || savedModel?.model !== chosen.model || savedModel?.connection !== chosen.connection) {
                    await appendSessionEvent(runSession, { type: "meta", chatSettings: { model: chosen } });
                  }
                }
              }
              const approveTool = async (approval: { tool: string; args: Record<string, unknown>; reason: string; turn: number }) => {
                if (closed || controller.signal.aborted) return false;
                const approvalId = randomUUID();
                event("approvalRequired", { approvalId, ...approval }, runId);
                return new Promise<boolean>((resolve) => {
                  approvals.set(approvalId, resolve);
                  controller.signal.addEventListener("abort", () => { approvals.delete(approvalId); resolve(false); }, { once: true });
                });
              };
              const exitCode = await invokeMain({
                argv: ["run", "--cwd", runWorkspace, "--session", runSession.id,
                  ...(!providerTarget && typeof payload.model === "string" && payload.model ? ["--model", payload.model] : []), "--", prompt],
                cwd: runWorkspace, env, penguinHome, stdin: Readable.from([]), stdout: sink, stderr: runStderr,
                desktop: {
                  continueSession: true, terminalSession: true, projectId: runSession.projectId ?? project?.id, signal: controller.signal, approveTool,
                  providerTarget,
                  ...(agent ? { initialTool: { id: randomUUID(), name: "task", args: { agent, prompt } } } : {}),
                  sources: project?.sources.map((source) => ({ ...source, scope: "project" as const })),
                  ui: { onEvent: async (value) => event("ui", value, runId) },
                  onNotice: (text) => event("notice", text, runId),
                  onSession: (id) => event("session", { id }, runId),
                  onMessage: (value) => event("message", value, runId),
                  onAssistantStart: (turn) => event("assistantStart", { turn }, runId),
                  onReasoning: (turn, text) => event("reasoning", { turn, text }, runId),
                  onDelta: (content, turn) => event("delta", { content, turn }, runId),
                  onResponse: (metadata) => event("response", metadata, runId),
                },
              });
              if (controller.signal.aborted) status = "aborted";
              else if (exitCode !== 0) {
                status = "failed";
                errorMessage = diagnostics.trim() || `The agent stopped before completing the response (exit ${exitCode}). Check the selected model, permissions and turn limit, then retry.`;
              }
            } catch (error) {
              status = controller.signal.aborted ? "aborted" : "failed";
              errorMessage = error instanceof Error ? error.message : String(error);
            } finally {
              if (errorMessage) errorMessage = providers.redactDiagnostic(redactSecretsInString(errorMessage));
              const final: RunState = { ...state, status,
                updatedAt: new Date().toISOString(), ...(errorMessage ? { error: errorMessage } : {}) };
              try {
                await withFileLock(opFile + ".lock", async () => writeRunState(opFile, final));
              } catch (error) {
                errorMessage ??= error instanceof Error ? error.message : String(error);
              }
              try { await lease.release(); }
              catch (error) { errorMessage ??= error instanceof Error ? error.message : String(error); }
              activeRuns.delete(runId);
              event("runFinished", { sessionId: runSession.id, status, error: errorMessage }, runId);
            }
          })();
          break;
        }
        case "shutdown":
          send({ id: request.id, type: "result", data: { stopped: true } });
          input.close();
          return;
        default:
          throw new Error("Unknown TUI operation: " + request.type);
      }
      send({ id: request.id, type: "result", data });
    } catch (error) {
      send({ id: request.id, type: "error", error: providers.redactDiagnostic(error instanceof Error ? error.message : String(error)) });
    }
  };
  const createFromProject = async (projectId: unknown, model: unknown): Promise<Session> => {
    if (typeof projectId !== "string") throw new Error("A project must be selected before running.");
    const registry = await loadProjectRegistry(penguinHome);
    const project = registry.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("Project no longer exists.");
    const workspace = project.workspace ?? cwd;
    const config = await loadConfig({ penguinHome, workspace, env, trustProject });
    return createSession({ workspace, projectId, penguinHome, model: String(model ?? config.model?.name ?? defaultModelFor(config.model?.provider ?? "openai-compatible")), title: "New session" });
  };
  send({ type: "event", event: "ready", data: { version: TUI_PROTOCOL_VERSION } });
  let requestQueue = Promise.resolve();
  input.on("line", (line) => {
    if (Buffer.byteLength(line, "utf8") > MAX_TUI_LINE_BYTES) { send({ type: "error", error: "TUI request exceeds the 1 MiB limit." }); return; }
    requestQueue = requestQueue.then(() => {
      if (!closed) return handle(parseTuiRequest(line));
    }).catch((error) => {
      send({ type: "error", error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve) => input.on("close", resolve));
  closed = true;
  for (const resolveApproval of approvals.values()) resolveApproval(false);
  approvals.clear();
  for (const run of activeRuns.values()) run.controller.abort();
  await requestQueue;
  await Promise.all([...activeRuns.values()].map((run) => run.task));
  return 0;
}
