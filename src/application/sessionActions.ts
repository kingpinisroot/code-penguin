import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import type { MainOptions } from "../cli.js";
import { loadConfig, PENGUIN_CONFIG_FILE_NAME, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME,
  readUserSettings, saveUserConfig, type PermissionMode } from "../config/index.js";
import { mcpCatalog } from "../mcp/catalog.js";
import { activePluginComponents, PluginRegistry } from "../plugins/index.js";
import { loadProjectRegistry } from "../projects/index.js";
import { appendSessionEvent, chatSettings, exportSessionMarkdown, loadSession, redactSecretsInString,
  revertSessionTurn, summarizeTokenUsage, type Session } from "../sessions/index.js";
import { defaultModelFor } from "../llm/provider.js";
import { DEFAULT_SUBAGENTS } from "../subagents/index.js";
import { withFileLock } from "../util/fileLock.js";
import { limitToChat } from "./chatAccess.js";
import { claimSessionRun, sessionRunOwner } from "./sessionRunLease.js";

export const SESSION_ACTIONS = ["sessionUndo", "sessionRedo", "sessionCompact", "sessionUsage", "sessionExport",
  "agents", "mcp", "permissions", "settings", "status"] as const;
type SessionAction = typeof SESSION_ACTIONS[number];

export function createSessionActions(options: {
  penguinHome: string; cwd: string; env: NodeJS.ProcessEnv; invokeMain: (options: MainOptions) => Promise<number>;
}) {
  const { penguinHome, cwd, env, invokeMain } = options;
  const configPath = path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME);
  const trustProject = /^(?:1|true|yes)$/i.test(env.PENGUIN_TRUST_PROJECT ?? "");
  const configFor = (workspace: string) => loadConfig({ penguinHome, workspace, env, trustProject });
  const agents = async () => [...DEFAULT_SUBAGENTS, ...activePluginComponents(await new PluginRegistry(penguinHome).list()).agents]
    .map(({ name, description }) => ({ name, description }));

  async function execute(type: SessionAction, payload: Record<string, unknown>) {
    if (payload.args !== undefined && (typeof payload.args !== "string" || payload.args.length > 4096)) {
      throw new Error("Command arguments must be text under 4096 characters.");
    }
    const args = typeof payload.args === "string" ? payload.args.trim() : "";
    const noArgs = (name: string) => { if (args) throw new Error(`/${name} takes no arguments.`); };
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
    const getSession = () => {
      if (!sessionId) throw new Error("Choose a conversation first.");
      return loadSession({ id: sessionId, penguinHome });
    };
    const edit = async <T>(change: (session: Session) => Promise<T>): Promise<T> => {
      if (!sessionId) throw new Error("Choose a conversation first.");
      const lease = await claimSessionRun(penguinHome, sessionId, randomUUID());
      if (!lease.acquired) throw new Error("Wait for the active run before changing this conversation.");
      try { return await change(await getSession()); }
      finally { await lease.release(); }
    };
    const workspaceFor = async (session?: Session) => {
      const registry = await loadProjectRegistry(penguinHome);
      const id = session?.projectId ?? payload.projectId ?? registry.activeProjectId;
      return registry.projects.find((project) => project.id === id)?.workspace ?? session?.workspace ?? cwd;
    };

    switch (type) {
      case "sessionUndo": case "sessionRedo": {
        const direction = type === "sessionUndo" ? "undo" : "redo";
        noArgs(direction);
        const prompt = await edit((session) => revertSessionTurn(session, direction));
        return direction === "undo"
          ? { prompt, message: "Last conversation turn hidden. Workspace files were unchanged." }
          : { message: "Conversation turn restored. Workspace files were unchanged." };
      }
      case "sessionCompact": {
        const focus = args.match(/^focus(?:\s+([\s\S]*))?$/i);
        if (focus) {
          const text = focus[1]?.trim() ?? "";
          if (text.length > 2000) throw new Error("Keep compaction focus under 2000 characters.");
          await edit((session) => appendSessionEvent(session, { type: "meta", chatSettings: { compactFocus: text || null } }));
          return { message: text ? "Compaction focus saved for this session." : "Compaction focus cleared." };
        }
        if (args && args !== "off") throw new Error("Use /compact, /compact off or /compact focus <instructions>.");
        await edit((session) => appendSessionEvent(session, { type: "meta", chatSettings: { compact: args !== "off" } }));
        return { message: args ? "Default compaction restored." : "Earlier context compaction enabled for this session. The transcript is preserved." };
      }
      case "sessionUsage": {
        noArgs("usage");
        const session = await getSession();
        const tokenUsage = summarizeTokenUsage(session.events);
        const totals = [tokenUsage.reported, tokenUsage.estimated, tokenUsage.legacy]
          .flatMap((usage, i) => Object.keys(usage).length ?
            [`${["Reported", "Estimated", "Legacy"][i]} tokens: ${Object.entries(usage).map(([name, count]) => `${name} ${count}`).join(", ")}`] : []);
        return { usage: session.usage, tokenUsage, message: [`${session.usage.messageCount} messages, ${session.usage.toolCallCount} tool calls`,
          ...(totals.length ? totals : ["No token usage has been recorded."])].join("\n") };
      }
      case "sessionExport": {
        const session = await getSession();
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const file = path.resolve(await workspaceFor(session), args || `penguin-${session.id}-${stamp}.md`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        try {
          await fs.writeFile(file, exportSessionMarkdown(session), { mode: 0o600, flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${file} already exists. Choose another file name.`);
          throw error;
        }
        return { file, message: `Exported conversation to ${file}` };
      }
      case "agents": {
        noArgs("agents");
        const available = await agents();
        return { agents: available, message: `Available helpers: ${available.map(({ name }) => name).join(", ")}` };
      }
      case "mcp": {
        const workspace = await workspaceFor();
        const config = await configFor(workspace);
        const servers = Object.entries(config.mcpServers ?? {}).map(([name, { transport, disabled }]) => ({ name, transport, disabled: !!disabled }));
        if (args === "catalog") {
          const catalog = mcpCatalog(config.mcpServers ?? {});
          return { catalog, message: catalog.entries.map(({ name, description }) => `${name}: ${description}`).join("\n") };
        }
        if (!args || args === "list") return { servers, message: servers.length
          ? servers.map(({ name, transport, disabled }) => `${name} (${transport}): ${disabled ? "disabled" : "configured"}`).join("\n")
          : "No MCP servers are configured." };
        const [action, server = "", extra] = args.split(/\s+/);
        if (action !== "test" || extra) throw new Error("Use /mcp, /mcp catalog, or /mcp test [server].");
        if (server && !servers.some(({ name }) => name === server)) throw new Error(`Unknown MCP server ${server}. Use /mcp to list servers.`);
        const output: Record<"out" | "err", string> = { out: "", err: "" };
        const stream = (key: "out" | "err") => new Writable({ write(chunk, _encoding, done) {
          if (output[key].length < 8192) output[key] = (output[key] + chunk.toString()).slice(0, 8192);
          done();
        } });
        const code = await invokeMain({ argv: ["mcp", "test", "--", ...(server ? [server] : [])], penguinHome, cwd: workspace,
          env, stdin: Readable.from([]), stdout: stream("out"), stderr: stream("err") });
        const details = redactSecretsInString([output.out.trim(), output.err.trim()].filter(Boolean).join("\n"));
        if (code !== 0) throw new Error(details || "MCP test failed without a diagnostic. Check the configured server with /mcp.");
        return { message: details || "MCP connection test completed." };
      }
      case "permissions": {
        const workspace = await workspaceFor();
        if (args) {
          if (args !== "default" && args !== "plan" && args !== "accept-edits") {
            throw new Error("Use /permissions [default|plan|accept-edits].");
          }
          const mode: PermissionMode = args;
          await withFileLock(`${configPath}.lock`, async () => {
            const config = await readUserSettings(penguinHome);
            config.permissions = { ...config.permissions, mode };
            await saveUserConfig(penguinHome, config);
          });
        }
        const config = await configFor(workspace);
        const mode = config.permissions?.mode ?? "default";
        const sandbox = config.sandbox?.mode ?? "workspace-write";
        return { mode, sandbox, message: [`Permission mode: ${mode}`, `Sandbox: ${sandbox}`, `Default policy: ${config.permissions?.default ?? "ask"}`,
          ...(args && mode !== args ? [`Saved ${args} to user settings; a higher priority setting supplies ${mode}.`] : [])].join("\n") };
      }
      case "settings": case "status": {
        noArgs(type);
        const session = sessionId ? await getSession() : undefined;
        const workspace = await workspaceFor(session);
        if (type === "settings") {
          const projectConfigPath = path.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME);
          return { configPath, projectConfigPath, message: `User settings: ${configPath}\nProject settings: ${projectConfigPath}\nUse /connect, /models or /permissions to change settings.` };
        }
        const config = await configFor(workspace);
        const saved = chatSettings(session?.events ?? []);
        const runId = session && await sessionRunOwner(penguinHome, session.id);
        const provider = saved.model?.provider ?? config.model?.provider ?? "openai-compatible";
        const model = saved.model?.model ?? config.model?.name ?? defaultModelFor(provider);
        const { notice } = limitToChat(config.sandbox?.mode ?? "workspace-write", saved.permissionPreset);
        return { provider, model, runId, message: [`Workspace: ${workspace}`, `Session: ${session?.title || session?.id || "New conversation"}`,
          `Model: ${provider} / ${model}`, `Permissions: ${config.permissions?.mode ?? "default"}`, ...(notice ? [notice] : []), `Run: ${runId ? "active" : "idle"}`].join("\n") };
      }
    }
  }
  return { execute, agents };
}
