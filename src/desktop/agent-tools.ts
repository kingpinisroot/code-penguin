// External lead agents also get scoped read-only conversation search when permitted.
// Desktop tools for chat runs: artifactWrite and proposeMemory. Native runs get
// them as host tools; external runtimes through the run's orchestrator
// (externalDesktopTools), with the user's permission rules applied here.
// Both write only application-managed records that the user reviews. See
// src/desktop/ARTIFACTS_CONTRACT.md and src/desktop/MEMORY_DRAFTS_CONTRACT.md.
// A top-level run also gets the delegation tools (orchestrator_capabilities,
// delegate_task) when it has an orchestrator; see src/desktop/orchestrator.ts.
import { randomUUID } from "node:crypto";
import type { HostToolContext, HostToolProvider, ToolApprovalRequest } from "../core/loop.js";
import type { PermissionEngine } from "../permissions/engine.js";
import type { RuntimeToolset } from "../runtime/agent.js";
import { REQUEST_SECRET_TOOL_SPEC, SHELL_TOOL_SPEC } from "../runtime/orchestrator-tools.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { bash } from "../tools/bash.js";
import { conversationSearch, conversationSearchSpec } from "../tools/conversations.js";
import type { ToolContext, ToolSpec } from "../tools/types.js";
import { ARTIFACT_LIMITS, type Artifact, type ArtifactStore } from "./artifacts.js";
import { MEMORY_DRAFT_LIMITS, type MemoryDraft, type MemoryDraftStore } from "./memory-drafts.js";
import { DELEGATE_TASK_TOOL_SPEC, ORCHESTRATOR_CAPABILITIES_TOOL_SPEC, type RunOrchestrator } from "./orchestrator.js";
import { TASK_CANCEL_TOOL_SPEC, TASK_STATUS_TOOL_SPEC } from "../runtime/orchestrator-tools.js";
import { RequestError } from "./request.js";

export const ARTIFACT_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "artifactWrite",
  description: "Create or update an artifact: a standalone document shown to the user beside this conversation, such as a report, " +
    "plan, specification or longer write-up. Use it only when the user asks for a document or when the answer is a substantial " +
    "deliverable they will want to keep or reuse. Do not use it for short answers or to mirror workspace files; change files with " +
    "the file tools instead. Omit artifactId to create one; pass the artifactId from an earlier result to replace that artifact's " +
    `title and content. Content is Markdown (format "markdown") or source text (format "code"), at most ${ARTIFACT_LIMITS.contentBytes / 1024} KiB.`,
  inputSchema: {
    type: "object",
    properties: {
      artifactId: { type: "string", description: "Artifact to update, from an earlier artifactWrite result. Omit to create a new artifact." },
      title: { type: "string", description: `Short title, up to ${ARTIFACT_LIMITS.titleChars} characters.` },
      content: { type: "string", description: "The complete content. An update replaces the previous content." },
      format: { type: "string", enum: ["markdown", "code"], description: "Defaults to markdown when creating." },
      language: { type: "string", description: "Code artifacts only: language name such as typescript." },
    },
    required: ["title", "content"],
    additionalProperties: false,
  },
});

export const MEMORY_DRAFT_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "proposeMemory",
  description: "Propose a project memory note for the user to review. This does not save anything: the note is written to project " +
    "memory only if the user accepts it. Use it on your own initiative, without being asked, when you learn a durable fact about this " +
    "project, such as a convention, an architecture decision or a recurring command, that would help in future conversations. Never include secrets, credentials or personal data, and do not " +
    "propose conversation summaries. Do not propose a note again after the user dismissed it. " +
    `At most ${MEMORY_DRAFT_LIMITS.perRun} proposals per run.`,
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: `Short title, up to ${MEMORY_DRAFT_LIMITS.titleChars} characters.` },
      content: { type: "string", description: `The note in Markdown, at most ${MEMORY_DRAFT_LIMITS.contentBytes / 1024} KiB.` },
      reason: { type: "string", description: `Why this is worth remembering, in one sentence (up to ${MEMORY_DRAFT_LIMITS.reasonChars} characters).` },
    },
    required: ["title", "content", "reason"],
    additionalProperties: false,
  },
});

export const ASK_USER_LIMITS = Object.freeze({ questions: 4, options: 4, header: 12, question: 300, label: 60, description: 200, reason: 300 });

export const ASK_USER_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "ask_user",
  description: "Ask the user 1 to 4 multiple-choice questions and wait for the answers. Use it when a decision is genuinely the " +
    "user's to make and you cannot resolve it from the request, the code or a sensible default, for example a choice between " +
    "approaches. Give 2 to 4 options per question; the user can always type another answer instead. Do not use it for yes/no " +
    "permission to run a tool (tools ask on their own), to ask for secrets (use request_secret) or to ask whether to continue.",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array", minItems: 1, maxItems: ASK_USER_LIMITS.questions,
        items: {
          type: "object",
          properties: {
            header: { type: "string", description: `A short label for the question, up to ${ASK_USER_LIMITS.header} characters.` },
            question: { type: "string", description: "The complete question, ending with a question mark." },
            options: {
              type: "array", minItems: 2, maxItems: ASK_USER_LIMITS.options,
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: `The choice in 1 to 5 words, up to ${ASK_USER_LIMITS.label} characters.` },
                  description: { type: "string", description: "What this choice means or what happens with it." },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
            multiSelect: { type: "boolean", description: "Allow more than one choice. Default false." },
          },
          required: ["header", "question", "options"],
          additionalProperties: false,
        },
      },
      reason: { type: "string", description: "Optional: one sentence on why you are asking." },
    },
    required: ["questions"],
    additionalProperties: false,
  },
});

export const GIT_COMMIT_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "git_commit",
  description: "Commit changes in this chat's Git repository. The user sees the message, the files and the line counts and " +
    "approves the commit unless their settings allow it. Pass `paths` to stage those files first; without it, what is already " +
    "staged is committed. Prefer this over running git commit in the shell. Write a concise message in the project's style.",
  inputSchema: {
    type: "object",
    properties: {
      message: { type: "string", description: "The commit message: a short subject line, optionally a blank line and a body." },
      paths: { type: "array", items: { type: "string" }, description: "Workspace-relative files or folders to stage before committing." },
      outsideSandbox: { type: "boolean", description: "The project's Git hooks run in the sandbox. Set this only after a hook failed because " +
        "it needs something the sandbox does not have, such as a tool in the home folder. The user is asked every time." },
    },
    required: ["message"],
    additionalProperties: false,
  },
});

export const GIT_PUSH_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "git_push",
  description: "Push the current branch to its remote. The user approves every push; it is never forced. Commit first.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
});

export const GIT_PULL_REQUEST_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "git_pull_request",
  description: "Open a pull request for the current branch on GitHub (or a compare page on GitHub or GitLab). Push the branch " +
    "first. The user approves every pull request. Title and body default to the commits.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Pull request title." },
      body: { type: "string", description: "Pull request description in Markdown." },
      base: { type: "string", description: "The branch to merge into. Default: the remote's default branch." },
    },
    additionalProperties: false,
  },
});

/** Git for the agent, in the chat's run folder; see .local Stage C contract and WORKBENCH_CONTRACT.md. */
export interface AgentGit {
  commit(args: Record<string, unknown>, context: HostToolContext): Promise<unknown>;
  push(args: Record<string, unknown>, context: HostToolContext): Promise<unknown>;
  pullRequest(args: Record<string, unknown>, context: HostToolContext): Promise<unknown>;
}

export interface DesktopToolBinding {
  runId: string;
  projectId: string;
  /** The project's workspace for memory, or null when it has none. */
  memoryWorkspace: string | null;
  /** The conversation, once it has been saved. */
  sessionId(): string | undefined;
  artifacts: ArtifactStore;
  drafts: MemoryDraftStore;
  onArtifact(action: "created" | "updated", artifact: Artifact, toolCallId: string): void;
  onDraft(draft: MemoryDraft, duplicate: boolean, toolCallId: string): void;
  /** Removes this run's secrets from text that is stored; general patterns are always redacted. */
  scrub?(text: string): string;
  /**
   * The run's orchestrator. Only top-level runs pass one; without it the
   * delegation tools are not offered.
   */
  orchestrator?: RunOrchestrator;
  /** Workspace and project scope of conversationSearch. External runtimes only; native runs have the built-in tool. */
  conversations?(): Pick<ToolContext, "workspace" | "conversations">;
  /** The chat's secrets (request_secret). Without it the tool is not offered. */
  secrets?: ChatSecrets;
  /** Shows ask_user's questions and waits for the answers. Native runs only; without it the tool is not offered. */
  ask?(args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /** Git tools. Native runs only; without it they are not offered. */
  git?: AgentGit;
}

/**
 * Secrets the user enters for this chat (src/desktop/secret-vault.ts). `request` shows the
 * private form and returns the stored names; values never leave the desktop process except
 * as the environment of one shell command.
 */
export interface ChatSecrets {
  request(args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  environment(names: readonly string[]): Record<string, string>;
  scrub(value: unknown): unknown;
}

/** Git panel errors as tool errors: the stable code, the message and Git's own output (hook messages). */
function gitToolFailure(error: unknown): never {
  if (error instanceof RequestError && error.code) {
    const output = (error.details as { output?: unknown } | undefined)?.output;
    throw new Error(`${error.code}: ${error.message}${typeof output === "string" && output ? `\n${output}` : ""}`);
  }
  toolFailure(error);
}

/** Turn API errors into tool errors that keep their stable code. */
function toolFailure(error: unknown): never {
  if (error instanceof RequestError) throw new Error(error.code ? `${error.code}: ${error.message}` : error.message);
  throw error;
}

/**
 * Penguin's sandboxed shell for an external runtime whose own shell has no OS
 * sandbox (see PENGUIN_SHELL_RUNTIMES). Commands follow the same rules as a
 * Penguin run: the dangerous-command check and deny rules refuse, and an ask
 * decision prompts only when the run's approval mode prompts.
 */
export interface ExternalShell {
  /** The run's workspace, the sandbox's root. */
  workspace: string;
  /** Read-only for Read Only, workspace-write for Workspace Write. */
  sandbox: SandboxManager;
  /** False for the explicit presets, which bypass prompts because the sandbox is the boundary. */
  prompts: boolean;
  approve(request: ToolApprovalRequest): Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  /** The chat's secrets for the `secrets` argument; without it the argument is refused. */
  secretEnvironment?(names: readonly string[]): Record<string, string>;
}

async function runExternalShell(shell: ExternalShell, permissions: Pick<PermissionEngine, "checkTool">,
  args: Record<string, unknown>, signal: AbortSignal) {
  const { command, cwd, timeoutMs, secrets } = args;
  if (typeof command !== "string" || !command.trim()) throw new Error("shell: command must be a non-empty string.");
  if (secrets !== undefined && (!Array.isArray(secrets) || secrets.length > 8 || secrets.some((name) => typeof name !== "string"))) {
    throw new Error("shell: secrets must be a list of up to 8 secret names.");
  }
  const names = (secrets ?? []) as string[];
  if (names.length && !shell.secretEnvironment) throw new Error("shell: no secrets are available here. Ask the user with request_secret.");
  if (cwd !== undefined && typeof cwd !== "string") throw new Error("shell: cwd must be a string.");
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs))) {
    throw new Error("shell: timeoutMs must be a number.");
  }
  const decision = permissions.checkTool("bash", { command }, true);
  if (decision === "deny") throw new Error("A permission rule or Penguin's dangerous-command check does not allow this command.");
  if (decision === "ask" && shell.prompts && !await shell.approve({ turn: 1, tool: "shell",
    args: { command, ...(cwd ? { cwd } : {}), ...(names.length ? { secrets: names } : {}) },
    reason: "Allow this shell command once?" })) {
    throw new Error("The user declined this command.");
  }
  signal.throwIfAborted();
  const result = await bash({ command, ...(cwd !== undefined ? { cwd } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(names.length ? { secrets: names } : {}) },
  { workspace: shell.workspace, sandbox: shell.sandbox, signal, env: shell.env ?? process.env,
    readOnly: shell.sandbox.getMode() === "read-only",
    ...(shell.secretEnvironment ? { secretEnvironment: (list: readonly string[]) => shell.secretEnvironment!(list) } : {}) });
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
}

/**
 * Penguin's shell alone, for a delegate on Claude Code, OpenCode or Antigravity. Delegates get no other
 * desktop tools (artifacts, memory drafts, conversation search).
 */
export function externalShellTools(shell: ExternalShell, permissions: Pick<PermissionEngine, "checkTool">,
  signal: AbortSignal): RuntimeToolset {
  return {
    specs: [SHELL_TOOL_SPEC],
    async call(name, args, _callId, callSignal) {
      if (name !== SHELL_TOOL_SPEC.name) throw new Error(`Unknown tool: ${name}`);
      return runExternalShell(shell, permissions, args, callSignal ? AbortSignal.any([signal, callSignal]) : signal);
    },
  };
}

/**
 * The same tools for an external runtime's lead model. There is no approval
 * prompt on this path, so a tool with a deny or ask rule is withheld. The
 * optional `shell` is the exception: it follows ExternalShell's rules.
 */
export function externalDesktopTools(binding: Omit<DesktopToolBinding, "orchestrator">, permissions: Pick<PermissionEngine, "checkTool">,
  signal: AbortSignal, shell?: ExternalShell): RuntimeToolset {
  // Questions and Git stay with Penguin's own agent in 0.6.0: an external runtime has its own, or calls tools without a prompt.
  const { ask: _ask, git: _git, ...shared } = binding;
  const tools = desktopTools(shared);
  const { conversations } = binding;
  // A tool that asks every time is never offered: external runtimes call tools without a prompt.
  const asksEveryTime = new Set(tools.specs.filter(({ approval }) => approval === "always").map(({ name }) => name));
  const allowed = (name: string, args?: Record<string, unknown>) => !asksEveryTime.has(name) && permissions.checkTool(name, args, true) === "allow";
  // Secrets are only usable through Penguin's shell, so request_secret comes with it. Rules apply as to the other tools.
  const secrets = shell?.secretEnvironment ? binding.secrets : undefined;
  return {
    specs: [...tools.specs.filter(({ name }) => name !== REQUEST_SECRET_TOOL_SPEC.name || secrets), ...(conversations ? [conversationSearchSpec] : [])]
      .filter(({ name }) => allowed(name)).concat(shell ? [SHELL_TOOL_SPEC] : []),
    async call(name, args, callId, callSignal) {
      if (shell && name === SHELL_TOOL_SPEC.name) {
        return runExternalShell(shell, permissions, args, callSignal ? AbortSignal.any([signal, callSignal]) : signal);
      }
      if (name === REQUEST_SECRET_TOOL_SPEC.name && !secrets) throw new Error("Secrets are not available in this session.");
      if (!allowed(name, args)) throw new Error("A permission rule does not allow this tool.");
      if (secrets && name === REQUEST_SECRET_TOOL_SPEC.name) {
        return secrets.request(args, callSignal ? AbortSignal.any([signal, callSignal]) : signal);
      }
      if (conversations && name === conversationSearchSpec.name) return conversationSearch(args, { ...conversations(), signal });
      return tools.execute(name, args, { signal, callId: callId ?? `call-${randomUUID()}` } as Parameters<typeof tools.execute>[2]);
    },
  };
}

/** Tools for one chat run. Counters are per run. */
export function desktopTools(binding: DesktopToolBinding): HostToolProvider {
  let created = 0;
  let proposed = 0;
  const { secrets } = binding;
  return {
    specs: [ARTIFACT_TOOL_SPEC, MEMORY_DRAFT_TOOL_SPEC,
      ...(binding.orchestrator ? [ORCHESTRATOR_CAPABILITIES_TOOL_SPEC, DELEGATE_TASK_TOOL_SPEC, TASK_STATUS_TOOL_SPEC, TASK_CANCEL_TOOL_SPEC] : []),
      ...(secrets ? [REQUEST_SECRET_TOOL_SPEC] : []),
      ...(binding.ask ? [ASK_USER_TOOL_SPEC] : []),
      ...(binding.git ? [GIT_COMMIT_TOOL_SPEC, GIT_PUSH_TOOL_SPEC, GIT_PULL_REQUEST_TOOL_SPEC] : [])],
    ...(binding.orchestrator ? { parallel: { tool: DELEGATE_TASK_TOOL_SPEC.name, limit: binding.orchestrator.maxConcurrent } } : {}),
    ...(secrets ? { secrets: { environment: (names: readonly string[]) => secrets.environment(names), scrub: (value: unknown) => secrets.scrub(value) } } : {}),
    async execute(name, input, context) {
      const { signal, callId, parent } = context;
      if (signal?.aborted) throw new Error("Run stopped");
      if (secrets && name === REQUEST_SECRET_TOOL_SPEC.name) return secrets.request(input, signal);
      if (binding.ask && name === ASK_USER_TOOL_SPEC.name) return binding.ask(input, signal);
      if (binding.git) {
        try {
          if (name === GIT_COMMIT_TOOL_SPEC.name) return await binding.git.commit(input, context);
          if (name === GIT_PUSH_TOOL_SPEC.name) return await binding.git.push(input, context);
          if (name === GIT_PULL_REQUEST_TOOL_SPEC.name) return await binding.git.pullRequest(input, context);
        } catch (error) { gitToolFailure(error); }
      }
      const { scrub } = binding;
      const args = scrub && (name === "artifactWrite" || name === "proposeMemory")
        ? Object.fromEntries(Object.entries(input).map(([key, value]) => [key, typeof value === "string" ? scrub(value) : value])) : input;
      try {
        if (binding.orchestrator && name === ORCHESTRATOR_CAPABILITIES_TOOL_SPEC.name) return await binding.orchestrator.capabilities(args);
        if (binding.orchestrator && name === TASK_STATUS_TOOL_SPEC.name) return binding.orchestrator.taskStatus(args);
        if (binding.orchestrator && name === TASK_CANCEL_TOOL_SPEC.name) return binding.orchestrator.taskCancel(args);
        if (binding.orchestrator && name === DELEGATE_TASK_TOOL_SPEC.name) {
          // Lifecycle events go out on the calling run's own stream, so they carry its conversation turn.
          return await binding.orchestrator.delegate(args, { callId, native: parent, signal,
            ...(parent ? { emit: (type, data) => parent.emit({ type, data }) } : {}) });
        }
        if (name === "artifactWrite") {
          const sessionId = binding.sessionId();
          if (!sessionId) throw new Error("This conversation has not been saved yet, so it cannot hold artifacts.");
          if (args.artifactId !== undefined) {
            if (typeof args.artifactId !== "string") throw new RequestError(400, "artifactId must be text.", "invalid_parameter");
            const artifact = await binding.artifacts.update(sessionId, args.artifactId,
              { title: args.title, content: args.content, language: args.language, format: undefined }, "agent");
            binding.onArtifact("updated", artifact, callId);
            return { artifactId: artifact.id, action: "updated", revision: artifact.revision, title: artifact.title, bytes: artifact.bytes };
          }
          if (created >= ARTIFACT_LIMITS.createsPerRun) {
            throw new RequestError(409, `A run can create ${ARTIFACT_LIMITS.createsPerRun} artifacts. Update an existing one instead.`, "run_artifact_limit");
          }
          const same = await binding.artifacts.identical(sessionId, args);
          if (same) return { artifactId: same.id, action: "unchanged", revision: same.revision, title: same.title, bytes: same.bytes };
          const artifact = await binding.artifacts.create(sessionId, args, { kind: "agent", runId: binding.runId, toolCallId: callId });
          created += 1;
          binding.onArtifact("created", artifact, callId);
          return { artifactId: artifact.id, action: "created", revision: artifact.revision, title: artifact.title, bytes: artifact.bytes };
        }
        if (name === "proposeMemory") {
          if (proposed >= MEMORY_DRAFT_LIMITS.perRun) {
            throw new RequestError(409, `A run can propose ${MEMORY_DRAFT_LIMITS.perRun} memory drafts.`, "run_draft_limit");
          }
          const { draft, duplicate } = await binding.drafts.propose(binding.projectId, binding.memoryWorkspace, args,
            { sessionId: binding.sessionId(), runId: binding.runId });
          if (!duplicate) proposed += 1;
          binding.onDraft(draft, duplicate, callId);
          return { draftId: draft.id, status: draft.status, duplicate,
            note: "Saved as a draft for the user to review. Project memory is unchanged until the user accepts it." };
        }
      } catch (error) { toolFailure(error); }
      throw new Error(`Unknown tool: ${name}`);
    },
  };
}
