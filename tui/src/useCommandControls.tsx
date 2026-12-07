import { useEffect, useRef, useState } from "react";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { BackendBridge } from "./bridge";
import { ActionPicker, CommandMenu } from "./commandMenu";
import { CommandPrompt, type PromptSpec } from "./commandPrompt";
import {
  applyCommandChoice, commandRows, getCommandMatch, moveMenuCursor, parseCommand,
  type CommandContext, type CommandId, type MenuChoice,
} from "./commands";

export type ModelSelection = { provider: string; model: string; connection?: string };
type ModelRow = ModelSelection & { baseUrl?: string; available: boolean; diagnostic?: string };
type Agent = { name: string; description: string };
type Item = { id: string; label: string; description?: string };
type Reply = { message?: string; prompt?: string; path?: string; agents?: Agent[] };
type Modal =
  | { kind: "picker"; title: string; rows: MenuChoice[]; choose: (row: MenuChoice) => void | Promise<void> }
  | { kind: "prompt"; spec: PromptSpec }
  | { kind: "notice"; title: string; text: string };

type Options = {
  bridge: BackendBridge;
  projectId: string;
  sessionId?: string;
  sessionTitle?: string;
  lastError?: string;
  projects: Item[];
  sessions: Item[];
  selection: ModelSelection;
  context: CommandContext;
  composer: string;
  setComposer: (value: string) => void;
  setStatus: (value: string) => void;
  restoreDraft: (value: string, sessionId?: string) => void;
  selectedModel: (value: ModelSelection, sessionId?: string, projectId?: string) => void;
  reload: () => void | Promise<void>;
  chooseSession: (id: string) => void;
  chooseProject: (id: string) => void;
  newSession: () => void;
  confirmDelete: () => void;
  edit: (draft: string) => Promise<string>;
  exit: () => void;
};

const safeMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useCommandControls(options: Options) {
  const { bridge, context, composer, projectId, sessionId, selection, setComposer, setStatus } = options;
  const [modal, setModal] = useState<Modal>();
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState<string>();
  const [catalog, setCatalog] = useState<ModelRow[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agent, setAgent] = useState<string>();
  const [promptKey, setPromptKey] = useState(0);
  const noticeScroll = useRef<ScrollBoxRenderable>(null);
  const scope = { projectId, sessionId };
  const close = () => setModal(undefined);
  const fail = (error: unknown) => {
    const text = safeMessage(error);
    setStatus(text.split("\n")[0]);
    setModal({ kind: "notice", title: "Command error", text });
  };
  const run = (action: () => void | Promise<void>) => { void Promise.resolve().then(action).catch(fail); };
  const picker = (title: string, rows: MenuChoice[], choose: (row: MenuChoice) => void | Promise<void>) =>
    setModal({ kind: "picker", title, rows, choose });
  const prompt = (title: string, hint: string, submit: (value: string) => void | Promise<void>, initial?: string, secret = false) => {
    setPromptKey((key) => key + 1);
    setModal({ kind: "prompt", spec: { title, hint, initial, secret, submit(value) { close(); run(() => submit(value)); } } });
  };
  const notice = (title: string, text: string) => setModal({ kind: "notice", title, text });
  const items = (rows: Item[]): MenuChoice[] => rows.map((row) => ({ ...row, value: row.id }));
  const providerRows = (rows: ModelRow[]): MenuChoice[] => items([...new Set(rows.map(({ provider }) => provider))]
    .map((provider) => ({ id: provider, label: provider, description: rows.find((row) => row.provider === provider && row.available)?.baseUrl })));
  const modelRows = (rows: ModelRow[]) => rows.map((row): MenuChoice => ({
    id: JSON.stringify([row.provider, row.model, row.connection]),
    value: row.provider + " " + row.model + (row.connection ? " @" + row.connection : ""), label: row.model,
    description: [row.provider, row.baseUrl, row.available ? "" : row.diagnostic ?? "Connect first"].filter(Boolean).join(" · "),
  }));
  const agentRows = (rows: Agent[]) => items([{ id: "default", label: "Default", description: "Use the main agent" },
    ...rows.map(({ name, description }) => ({ id: name, label: name, description }))]);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    void bridge.request<ModelRow[]>("providerCatalog", { projectId }).then((data) => { if (active) setCatalog(data); }).catch(() => undefined);
    void bridge.request<Reply>("agents", { projectId }).then((data) => { if (active) setAgents(data.agents ?? []); }).catch(() => undefined);
    return () => { active = false; };
  }, [bridge, projectId]);

  function argumentChoices(id: CommandId): MenuChoice[] {
    if (id === "connect" || id === "provider") return providerRows(catalog);
    if (id === "models") return modelRows(catalog);
    if (id === "agent") return agentRows(agents);
    if (id === "permissions") return items([
      { id: "default", label: "Default", description: "Use approval rules and ask when needed" },
      { id: "plan", label: "Plan", description: "Read-only tools" },
      { id: "accept-edits", label: "Accept edits", description: "Approve eligible edits automatically" },
    ]);
    if (id === "compact") return items([{ id: "off", label: "off", description: "Restore the automatic compaction threshold" }]);
    if (id === "mcp") return items([
      { id: "list", label: "list", description: "List configured servers" },
      { id: "catalog", label: "catalog", description: "Browse the built-in server catalog" },
      { id: "test", label: "test", description: "Probe configured server connections" },
    ]);
    return [];
  }
  const match = !modal && dismissed !== composer ? getCommandMatch(composer, context, argumentChoices) : undefined;

  async function getCatalog() {
    const rows = await bridge.request<ModelRow[]>("providerCatalog", scope);
    setCatalog(rows);
    return rows;
  }

  async function setModel(pair: ModelSelection) {
    const chosen = await bridge.request<ModelSelection>("selectModel", { ...scope, ...pair });
    options.selectedModel(chosen, sessionId, projectId);
    setStatus("Selected " + chosen.provider + " · " + chosen.model);
  }

  function browseModels(rows: ModelRow[], provider?: string) {
    const choices = modelRows(provider ? rows.filter((row) => row.provider === provider) : rows);
    picker(provider ? "Models · " + provider : "Models", choices, ({ value }) => {
      const separator = value.indexOf(" ");
      return selectArgument(value.slice(0, separator), value.slice(separator + 1));
    });
  }

  function selectArgument(provider: string, value: string) {
    const [, model, connection] = /^(.*?)(?: @([a-z0-9-]+))?$/.exec(value) ?? [];
    return setModel({ provider, model, connection });
  }

  function connect(provider: string, rows: ModelRow[]) {
    const current = rows.find((row) => row.provider === provider);
    const validate = async (input: { baseUrl?: string; apiKeyEnv?: string; apiKey?: string; model?: string }) => {
      setStatus("Connecting to " + provider + "…");
      const result = await bridge.request<ModelSelection & { persistent: boolean; models: string[] }>("providerConnect",
        { ...scope, provider, ...input });
      const fresh = await getCatalog();
      const models = new Set(result.models);
      const connected = fresh.filter((row) => row.provider === provider && row.connection === result.connection && models.has(row.model));
      if (connected.length > 1) {
        setStatus(result.persistent ? "Connection saved" : "Connected for this TUI process");
        browseModels(connected, provider);
      } else {
        await setModel(result);
        setStatus((result.persistent ? "Provider settings saved" : "Provider configured for this TUI process") + " · " + result.model);
      }
    };
    const mode = async (credentials: { baseUrl?: string; apiKeyEnv?: string; apiKey?: string }) => {
      picker("Find a model", [
        { id: "discover", label: "Discover models", value: "discover", description: "Query the provider's model catalog" },
        { id: "manual", label: "Enter a model ID", value: "manual", description: "Use for endpoints without model discovery" },
      ], ({ value }) => {
        if (value === "discover") return validate(credentials);
        prompt("Model ID", "Use the exact model ID from your provider.", (model) => {
          if (!model) throw new Error("Enter a model ID.");
          return validate({ ...credentials, model });
        }, current?.model);
      });
    };
    if (provider === "mock") { run(() => validate({ model: "mock" })); return; }
    prompt("Endpoint · " + provider, "Enter an HTTP(S) base URL, or leave blank for the provider default.", (baseUrl) => {
      const endpoint = { baseUrl: baseUrl || undefined };
      picker("Credentials · " + provider, [
        { id: "env", label: "Environment variable", value: "env", description: "Save the variable name in Code Penguin settings" },
        { id: "paste", label: "Paste API key", value: "paste", description: "Kept in memory for this TUI process" },
        { id: "skip", label: "Use existing credentials or no key", value: "skip", description: "Use configured credentials for this endpoint when available" },
      ], ({ value }) => {
        if (value === "skip") return mode(endpoint);
        const secret = value === "paste";
        prompt(secret ? "API key" : "API key environment variable",
          secret ? "The key is hidden and will be cleared when you exit." : "Use a variable already set in the environment that launched this TUI.",
          (credential) => {
            if (!credential) throw new Error(secret ? "Enter the API key." : "Enter an environment variable name.");
            return mode({ ...endpoint, ...(secret ? { apiKey: credential } : { apiKeyEnv: credential }) });
          }, undefined, secret);
      });
    }, current?.baseUrl);
  }

  async function execute(text: string) {
    const { id, args } = parseCommand(text, context);
    switch (id) {
      case "new": options.newSession(); return;
      case "exit": options.exit(); return;
      case "abort": await bridge.abortRun(); return;
      case "project": picker("Projects", items(options.projects), ({ value }) => options.chooseProject(value)); return;
      case "sessions": picker("Sessions", items(options.sessions), ({ value }) => options.chooseSession(value)); return;
      case "delete": options.confirmDelete(); return;
      case "rename": {
        const rename = async (title: string) => {
          await bridge.request("renameSession", { ...scope, title });
          await options.reload();
          setStatus("Session renamed");
        };
        if (args) await rename(args);
        else prompt("Rename session", "Enter a title of 1–100 characters.", rename, options.sessionTitle);
        return;
      }
      case "models": {
        const [, first, second] = /^(\S+)(?:\s+(.*))?$/.exec(args) ?? [];
        if (second) await selectArgument(first, second);
        else if (first) {
          const rows = await getCatalog();
          if (rows.some((row) => row.provider === first)) browseModels(rows, first);
          else await setModel({ provider: selection.provider, model: first, connection: selection.connection });
        } else browseModels(await getCatalog());
        return;
      }
      case "connect":
      case "provider": {
        const rows = await getCatalog();
        const choices = providerRows(rows);
        const choose = (provider: string) => {
          if (!choices.some(({ id }) => id === provider)) throw new Error("Unknown provider. Choose a provider from /provider.");
          if (id === "connect") { connect(provider, rows); return; }
          const available = rows.filter((row) => row.provider === provider && row.available);
          if (!available.length) { connect(provider, rows); return; }
          return available.length === 1 ? setModel(available[0]) : browseModels(available, provider);
        };
        if (args) await choose(args.toLowerCase());
        else picker(id === "connect" ? "Connect provider" : "Providers", choices, ({ value }) => choose(value));
        return;
      }
      case "agents":
      case "agent": {
        const result = await bridge.request<Reply>("agents", scope);
        const choices = agentRows(result.agents ?? []);
        setAgents(result.agents ?? []);
        const choose = (name: string) => {
          if (!choices.some(({ id }) => id === name)) throw new Error("Unknown agent. Choose an agent from /agents.");
          setAgent(name === "default" ? undefined : name);
          setStatus(name === "default" ? "Using the default agent" : "Delegating prompts to " + name);
        };
        if (args) choose(args);
        else picker("Agents", choices, ({ value }) => choose(value));
        return;
      }
      case "help":
        notice("Help", "Ctrl+P actions · Ctrl+O projects · Ctrl+N new · Ctrl+J/K sessions · Ctrl+C exit\n\n"
          + commandRows(context).map((row) => row.label + "  " + row.description).join("\n"));
        return;
      case "editor": setComposer(await options.edit(composer.trim().startsWith("/") ? "" : composer)); return;
      case "undo": case "redo": case "compact": case "usage": case "export": case "mcp": case "permissions": case "status": case "settings": {
        const type = ({ undo: "sessionUndo", redo: "sessionRedo", compact: "sessionCompact", usage: "sessionUsage", export: "sessionExport" } as Record<string, string>)[id] ?? id;
        const result = await bridge.request<Reply>(type, { ...scope, args });
        if (id === "undo" || id === "redo" || id === "compact") await options.reload();
        if (id === "undo" && result.prompt) options.restoreDraft(result.prompt, sessionId);
        if (id === "redo") options.restoreDraft("", sessionId);
        if (["usage", "mcp", "permissions", "status", "settings"].includes(id)) {
          const details = id === "status" ? [
            "Selected: " + selection.provider + " · " + selection.model + (agent ? " · " + agent : ""),
            options.lastError ? "Last backend error: " + options.lastError : "",
          ] : [];
          notice("/" + id, [result.message ?? "Done", ...details].filter(Boolean).join("\n"));
        }
        else setStatus(result.message ?? "Done");
        return;
      }
    }
  }

  function submit() {
    const row = match?.rows[Math.min(cursor, match.rows.length - 1)];
    const text = match && row ? applyCommandChoice(match, row) : composer;
    setComposer("");
    setDismissed(undefined);
    setCursor(0);
    run(() => execute(text));
  }

  function actionPalette() {
    setDismissed(composer);
    picker("Actions", commandRows(context), ({ value }) => execute(value));
  }

  return {
    agent, modal, close, fail, notice, submit, actionPalette,
    openProjects: () => picker("Projects", items(options.projects), ({ value }) => options.chooseProject(value)),
    updateComposer: (value: string) => { setCursor(0); setDismissed(undefined); setComposer(value); },
    dismissSlash: () => setDismissed(composer),
    scrollNotice: (lines: number) => noticeScroll.current?.scrollBy(lines),
    moveSlash: (direction: -1 | 1) => setCursor((index) => moveMenuCursor(index, direction, match?.rows.length ?? 0)),
    hasSlashMenu: !!match,
    slashMenu: match ? <CommandMenu title={match.mode === "commands" ? "Commands" : "Suggestions"} rows={match.rows} cursor={cursor} /> : null,
    dialog: modal?.kind === "picker" ? <ActionPicker key={modal.title} title={modal.title} rows={modal.rows}
      onClose={close} onChoose={(row) => { close(); run(() => modal.choose(row)); }} />
      : modal?.kind === "prompt" ? <CommandPrompt key={promptKey} spec={modal.spec} close={close} />
      : modal?.kind === "notice" ? <box flexDirection="column" flexShrink={0} height={12} border borderStyle="rounded" borderColor="#8f75cb" paddingX={1} maxHeight="55%">
        <text fg="#c4a7ff">{modal.title} · ↑/↓ scroll · Esc close</text>
        <scrollbox ref={noticeScroll} flexGrow={1}><text fg="#eee8f5">{modal.text}</text></scrollbox>
      </box> : null,
  };
}
