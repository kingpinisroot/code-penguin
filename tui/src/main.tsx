import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createCliRenderer, RGBA, SyntaxStyle, type TextareaRenderable } from "@opentui/core";
import { createRoot, useKeyboard, useOnResize, useRenderer } from "@opentui/react";
import { BackendBridge } from "./bridge";
import { runStartOutcome, type RunStartResult, type TuiResponse } from "./protocol";
import { SessionSelection } from "./sessionSelection";
import { useCommandControls, type ModelSelection } from "./useCommandControls";
import { editPrompt } from "./editPrompt";

type Project = { id: string; name: string; workspace: string | null };
type SessionMeta = { id: string; title?: string; model: string; updatedAt: string; messageCount: number };
type ChatEvent = { type: string; role?: string; content?: string; tool_calls?: Array<{ name: string; args: Record<string, unknown> }>; name?: string; timestamp?: string };
type LoadedSession = { id: string; projectId?: string; workspace: string; title?: string; model: string; events: ChatEvent[]; modelSelection?: ModelSelection; canUndo?: boolean; canRedo?: boolean };
type Approval = { approvalId: string; tool: string; reason: string; args: Record<string, unknown> };
type Init = { projects: Project[]; activeProjectId?: string; provider: string; model: string };

function App({ bridge, exit }: { bridge: BackendBridge; exit: () => void }) {
  const renderer = useRenderer();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [session, setSession] = useState<LoadedSession>();
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [connection, setConnection] = useState<string>();
  const [composer, setComposer] = useState("");
  const [running, setRunning] = useState(false);
  const runningRef = useRef(running);
  runningRef.current = running;
  const [streaming, setStreaming] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [activity, setActivity] = useState("");
  const [approval, setApproval] = useState<Approval>();
  const [deleteTarget, setDeleteTarget] = useState<string>();
  const [status, setStatus] = useState("Starting backend…");
  const [terminal, setTerminal] = useState({ width: 80, height: 24 });
  const projectIdRef = useRef(projectId);
  const modelRef = useRef(model);
  const composerRef = useRef<TextareaRenderable>(null);
  const [runError, setRunError] = useState("");
  const [runNotice, setRunNotice] = useState<{ sessionId: string; text: string }>();
  const undoneDraft = useRef("");
  const [selection] = useState(() => new SessionSelection());
  const runSessionRef = useRef("");
  const runSelectionRef = useRef(selection.current);
  const runProjectRef = useRef("");
  modelRef.current = model;
  const syntaxStyle = useMemo(() => SyntaxStyle.fromStyles({
    default: { fg: RGBA.fromHex("#d8d5e0") },
    "markup.heading.1": { fg: RGBA.fromHex("#c4a7ff"), bold: true },
    "markup.heading.2": { fg: RGBA.fromHex("#b8a0ee"), bold: true },
    "markup.raw": { fg: RGBA.fromHex("#b4d7b4") },
    keyword: { fg: RGBA.fromHex("#c4a7ff"), bold: true },
    string: { fg: RGBA.fromHex("#a6d189") },
    comment: { fg: RGBA.fromHex("#85808e"), italic: true },
    function: { fg: RGBA.fromHex("#8bd5ca") },
  }, renderer.nativeScene), [renderer]);

  const refreshSessions = useCallback(async (forProject = projectIdRef.current) => {
    if (!forProject) return;
    try {
      const list = await bridge.request<SessionMeta[]>("listSessions", { projectId: forProject });
      if (forProject === projectIdRef.current) setSessions(list);
    } catch (error) { if (forProject === projectIdRef.current) setStatus(messageOf(error)); }
  }, [bridge]);

  const loadSelected = useCallback((id: string) => selection.load(id,
    () => bridge.request<LoadedSession>("loadSession", { sessionId: id }),
    setSession, (error) => setStatus(messageOf(error))), [bridge, selection]);

  const selectProject = useCallback((id: string) => {
    if (id === projectIdRef.current) return;
    projectIdRef.current = id;
    selection.select();
    setSession(undefined);
    setSessions([]);
    setConnection(undefined);
    setProjectId(id);
  }, [selection]);

  useEffect(() => {
    let active = true;
    const unsubscribe = bridge.onMessage((message: TuiResponse) => {
      if (message.event === "backendClosed") {
        setRunning(false);
        setRunError(String(message.data ?? "The backend closed its pipe."));
        setStatus("Backend disconnected. Restart penguin tui to reconnect.");
      }
      if (message.type === "error" && !message.id) setStatus(message.error ?? "Backend protocol error");
      if (message.event === "delta") {
        const event = message.data as { value?: { content?: string } };
        setStreaming((current) => current + (event.value?.content ?? ""));
      }
      if (message.event === "reasoning") {
        const event = message.data as { value?: { text?: string } };
        setReasoning(event.value?.text ?? "");
      }
      if (message.event === "response") {
        const event = message.data as { value?: { providerName?: string; actualModel?: string } };
        if (event.value?.actualModel) setStatus("Running " + [event.value.providerName, event.value.actualModel].filter(Boolean).join(" · "));
      }
      if (message.event === "session") {
        const event = message.data as { value?: { id?: string } };
        if (event.value?.id) {
          runSessionRef.current = event.value.id;
          if (runSelectionRef.current === selection.current && !selection.current.id) {
            selection.select(event.value.id);
            setSession((current) => current ?? { id: event.value!.id!, projectId: projectIdRef.current, workspace: "", model: modelRef.current, events: [] });
          }
          void refreshSessions(projectIdRef.current);
        }
      }
      if (message.event === "message") {
        const event = message.data as { value?: { event?: ChatEvent } };
        if (event.value?.event && runProjectRef.current === projectIdRef.current) setSession((current) => current && current.id === runSessionRef.current
          ? { ...current, events: [...current.events, event.value!.event!] } : current);
      }
      if (message.event === "approvalRequired") {
        const event = message.data as { value?: Approval };
        if (event.value) setApproval(event.value);
      }
      if (message.event === "ui") {
        const event = message.data as { value?: { type?: string; data?: unknown } };
        const kind = event.value?.type;
        if (kind?.startsWith("agent_")) setActivity(kind.replace("agent_", "Subagent: "));
        if (kind === "agent_finished") setActivity("");
        if (kind === "tool_start") {
          const tool = event.value?.data as { name?: string } | undefined;
          setActivity("Running " + (tool?.name ?? "tool") + "…");
        }
        if (kind === "tool_end" || kind === "tool_error") setActivity("");
      }
      if (message.event === "notice") {
        const event = message.data as { value?: string };
        if (event.value) setRunNotice({ sessionId: runSessionRef.current, text: event.value });
      }
      if (message.event === "runFinished") {
        setRunning(false);
        setStreaming("");
        setReasoning("");
        setApproval(undefined);
        const event = message.data as { value?: { sessionId?: string; status?: string; error?: string } };
        if (event.value?.status === "failed" && event.value.error) setRunError(event.value.error);
        setStatus(event.value?.status === "failed" ? "Run failed · /status for details"
          : event.value?.status === "aborted" ? "Run stopped" : "Ready");
        const id = event.value?.sessionId ?? runSessionRef.current;
        if (id) {
          void loadSelected(id);
          void refreshSessions(projectIdRef.current);
        }
        runSessionRef.current = "";
      }
    });
    void bridge.request<Init>("init").then((value) => {
      if (!active) return;
      setProjects(value.projects);
      selectProject(value.activeProjectId ?? value.projects[0]?.id ?? "");
      setProvider(value.provider);
      setModel(value.model);
      setStatus(value.projects.length ? "Ready" : "No projects are configured");
    }).catch((error) => setStatus(messageOf(error)));
    return () => { active = false; unsubscribe(); };
  }, [bridge, loadSelected, refreshSessions, selectProject, selection]);

  useEffect(() => {
    void refreshSessions(projectId);
  }, [projectId, refreshSessions]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (runningRef.current) return;
      void bridge.request<Init>("init").then((value) => {
        setProjects(value.projects);
        if (value.activeProjectId && value.activeProjectId !== projectIdRef.current) {
          selectProject(value.activeProjectId);
          setProvider(value.provider);
          setModel(value.model);
        }
      }).catch(() => undefined);
      void refreshSessions();
      if (selection.current.id) void loadSelected(selection.current.id);
    }, 2500);
    return () => clearInterval(timer);
  }, [bridge, refreshSessions, loadSelected, selectProject, selection]);

  useOnResize((width, height) => setTerminal({ width, height }));

  const chooseProject = useCallback(async (next: Project) => {
    try {
      await bridge.request("activateProject", { projectId: next.id });
      const current = await bridge.request<Init>("init");
      selectProject(current.activeProjectId ?? next.id);
      setProvider(current.provider);
      setModel(current.model);
      await refreshSessions(next.id);
      setStatus("Project: " + next.name);
    } catch (error) { setStatus(messageOf(error)); }
  }, [bridge, refreshSessions, selectProject]);

  const chooseSession = useCallback(async (meta: SessionMeta) => {
    if (selection.current.id === meta.id) return;
    selection.select(meta.id);
    setSession(undefined);
    await loadSelected(meta.id);
  }, [loadSelected, selection]);

  const newSession = useCallback(() => {
    selection.select();
    setSession(undefined);
    setStatus("New session");
  }, [selection]);

  const selectedModel = session?.modelSelection ?? { provider, model, connection };
  const controls = useCommandControls({
    bridge, projectId, sessionId: session?.id, sessionTitle: session?.title, selection: selectedModel,
    projects: projects.map((project) => ({ id: project.id, label: project.name, description: project.workspace ?? undefined })),
    sessions: sessions.map((item) => ({ id: item.id, label: item.title || item.id, description: item.messageCount + " messages" })),
    context: {
      running, hasProject: !!projectId, hasSession: !!session,
      hasMessages: Boolean(session?.events.some((event) => event.role === "user")),
      canUndo: session?.canUndo, canRedo: session?.canRedo,
      canEdit: Boolean(process.env.VISUAL || process.env.EDITOR),
    },
    composer, setComposer, setStatus, lastError: runError,
    restoreDraft(value, id) {
      if (id !== selection.current.id) return;
      const previousUndo = undoneDraft.current;
      undoneDraft.current = value;
      setComposer((draft) => value ? draft || value : draft === previousUndo ? "" : draft);
    },
    selectedModel(value, id, forProject) {
      if (forProject !== projectIdRef.current) return;
      if (id) {
        setSession((current) => current?.id === id ? { ...current, modelSelection: value } : current);
        void loadSelected(id);
      } else {
        setProvider(value.provider);
        setModel(value.model);
        setConnection(value.connection);
      }
    },
    async reload() {
      if (session?.id) await loadSelected(session.id);
      await refreshSessions();
    },
    chooseSession(id) {
      const match = sessions.find((item) => item.id === id);
      if (match) void chooseSession(match);
    },
    chooseProject(id) {
      const match = projects.find((item) => item.id === id);
      if (match) void chooseProject(match);
    },
    newSession, confirmDelete: () => setDeleteTarget(session?.id), edit: (draft) => editPrompt(renderer, draft), exit,
  });

  const composerActive = !approval && !controls.modal && !deleteTarget;
  useEffect(() => {
    const input = composerRef.current;
    if (input && input.plainText !== composer) input.setText(composer);
  }, [composer, composerActive]);

  const sendPrompt = async () => {
    const text = composer.trim();
    if (text.startsWith("/")) { controls.submit(); return; }
    if (!text || running) return;
    if (!projectId) { setStatus("Choose a project first with Ctrl+O."); return; }
    setComposer("");
    setRunError("");
    setRunNotice(undefined);
    setStreaming("");
    setReasoning("");
    setRunning(true);
    runProjectRef.current = projectId;
    runSelectionRef.current = selection.current;
    runSessionRef.current = selection.current.id ?? "";
    setStatus("Starting run…");
    const operationId = crypto.randomUUID();
    try {
      const started = await bridge.request<RunStartResult>("startRun", {
        sessionId: selection.current.id, projectId, operationId, prompt: text,
        ...selectedModel, agent: controls.agent,
      });
      const outcome = runStartOutcome(started);
      if (outcome === "busy") {
        setRunning(false);
        setComposer(text);
        setStatus("Session already has an active run; your prompt is still in the composer.");
        void loadSelected(started.sessionId);
      } else if (outcome === "handled") {
        setRunning(false);
        setStatus("This request was already handled (" + started.status + ").");
      } else setStatus("Running " + selectedModel.model);
      await refreshSessions();
    } catch (error) { setRunning(false); setComposer((draft) => draft || text); controls.fail(error); }
  };

  const approve = useCallback(async (approved: boolean) => {
    if (!approval) return;
    try { await bridge.request("approval", { approvalId: approval.approvalId, approved }); }
    catch (error) { setStatus(messageOf(error)); }
    finally { setApproval(undefined); }
  }, [approval, bridge]);

  const deleteCurrent = async () => {
    if (!deleteTarget) return;
    setDeleteTarget(undefined);
    await bridge.request("deleteSession", { sessionId: deleteTarget });
    if (selection.current.id === deleteTarget) { selection.select(); setSession(undefined); }
    await refreshSessions();
    setStatus("Session deleted");
  };

  const moveSession = useCallback((direction: number) => {
    if (!sessions.length) return;
    const index = sessions.findIndex((item) => item.id === selection.current.id);
    const nextIndex = index < 0 ? 0 : (index + direction + sessions.length) % sessions.length;
    const next = sessions[nextIndex];
    if (next) void chooseSession(next);
  }, [chooseSession, selection, sessions]);

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") { exit(); return; }
    if (controls.modal) {
      if (key.name === "escape" && controls.modal.kind === "notice") controls.close();
      else if (controls.modal.kind === "notice" && (key.name === "up" || key.name === "down")) {
        controls.scrollNotice(key.name === "up" ? -1 : 1);
      }
      else if (key.ctrl && key.name === "p" && controls.modal.kind === "picker") controls.close();
      return;
    }
    if (deleteTarget) {
      key.preventDefault();
      if (key.name === "y") void deleteCurrent().catch(controls.fail);
      if (key.name === "n" || key.name === "escape") setDeleteTarget(undefined);
      return;
    }
    if (key.ctrl && key.name === "p" && !approval) { key.preventDefault(); controls.actionPalette(); return; }
    if (key.ctrl && key.name === "o" && !approval) { key.preventDefault(); controls.openProjects(); return; }
    if (key.ctrl && key.name === "n") { key.preventDefault(); newSession(); return; }
    if (key.ctrl && (key.name === "j" || key.name === "down")) { key.preventDefault(); moveSession(1); return; }
    if (key.ctrl && (key.name === "k" || key.name === "up")) { key.preventDefault(); moveSession(-1); return; }
    if (key.name === "escape") {
      if (controls.hasSlashMenu) { key.preventDefault(); controls.dismissSlash(); }
      else if (running) void bridge.abortRun().catch(controls.fail);
      return;
    }
    if (controls.hasSlashMenu && (key.name === "up" || key.name === "down")) {
      key.preventDefault();
      controls.moveSlash(key.name === "up" ? -1 : 1);
      return;
    }
    if (approval && (key.name === "y" || key.name === "n")) void approve(key.name === "y");
  });

  const currentProject = projects.find((project) => project.id === projectId);
  const visibleEvents = (session?.events ?? []).filter((item) => item.role === "user" || item.role === "assistant" || item.role === "tool");
  return (
    <box flexDirection="row" width="100%" height="100%" backgroundColor="#101016">
      <box width={30} flexDirection="column" border borderStyle="rounded" borderColor="#332b43" paddingX={1}>
        <text fg="#c4a7ff">CODE PENGUIN</text>
        <text fg="#8d8797">Ctrl+O projects · Ctrl+N new</text>
        <text fg="#6f6878">────────────────────────────</text>
        <text fg="#b5a2e8">PROJECTS</text>
        <text fg="#eee8f5">{currentProject ? "› " + currentProject.name : "› Choose a project"}</text>
        <text fg="#b5a2e8">SESSIONS</text>
        <scrollbox flexGrow={1} stickyScroll stickyStart="top" scrollbarOptions={{ showArrows: false }}>
          {sessions.map((item) => (
            <box key={item.id} flexDirection="column" paddingY={0}>
              <text fg={session?.id === item.id ? "#c4a7ff" : "#c7c2ce"}>
                {(session?.id === item.id ? "› " : "  ") + (item.title || item.id.slice(0, 14))}
              </text>
              <text fg="#77717f">  {item.messageCount} messages · {relative(item.updatedAt)}</text>
            </box>
          ))}
        </scrollbox>
        <text fg="#77717f">Ctrl+J/K session · /new</text>
      </box>
      <box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1}>
        <box flexDirection="row" justifyContent="space-between">
          <text fg="#eee8f5">{session?.title || (session ? "Session " + session.id.slice(0, 10) : "New conversation")}</text>
          <text fg="#b9a2ee">{selectedModel.provider} · {selectedModel.model}{controls.agent ? " · " + controls.agent : ""}</text>
        </box>
        <text fg="#51495e">──────────────────────────────────────────────────────────────────────────────</text>
        <scrollbox flexGrow={1} stickyScroll stickyStart="bottom" scrollbarOptions={{ showArrows: false }}>
          {visibleEvents.map((item, index) => (
            <box key={index} flexDirection="column" paddingY={1}>
              <text fg={item.role === "user" ? "#b9a2ee" : item.role === "assistant" ? "#9dc8b7" : "#8a8492"}>
                {item.role === "tool" ? "TOOL " + (item.name ?? "") : item.role?.toUpperCase()}
              </text>
              {item.content ? <markdown content={item.content} syntaxStyle={syntaxStyle} conceal streaming={false} /> : null}
              {item.tool_calls?.map((call, callIndex) => (
                <box key={callIndex} border borderStyle="rounded" borderColor="#332b43" paddingX={1}>
                  <text fg="#c4a7ff">Tool call · {call.name}</text>
                  <text fg="#9c96a5">{JSON.stringify(call.args, null, 2)}</text>
                </box>
              ))}
            </box>
          ))}
          {reasoning && runProjectRef.current === projectId ? <text fg="#77717f">Reasoning: {reasoning}</text> : null}
          {streaming && runProjectRef.current === projectId ? <markdown content={streaming} syntaxStyle={syntaxStyle} conceal streaming /> : null}
          {activity && runProjectRef.current === projectId ? <text fg="#b9a2ee">{activity}</text> : null}
          {approval ? (
            <box border borderStyle="rounded" borderColor="#c4a7ff" paddingX={1} flexDirection="column">
              <text fg="#f0c77a">Approval required · {approval.tool}</text>
              <text fg="#c7c2ce">{approval.reason}</text>
              <text fg="#9c96a5">{JSON.stringify(approval.args, null, 2)}</text>
              <text fg="#8d8797">Press Y to approve, N to deny</text>
            </box>
          ) : null}
          {deleteTarget ? (
            <box border borderStyle="rounded" borderColor="#e06c75" paddingX={1}>
              <text fg="#e06c75">Delete this session? Press Y to confirm, N to cancel.</text>
            </box>
          ) : null}
        </scrollbox>
        {controls.dialog}
        {!controls.modal && !approval && !deleteTarget ? controls.slashMenu : null}
        {runNotice && runNotice.sessionId === session?.id && !controls.modal ? <text fg="#f0c77a" wrapMode="word" flexShrink={0}>{runNotice.text}</text> : null}
        {runError && !controls.modal ? <text fg="#ee9ba5" wrapMode="word">{runError.slice(0, 360)}</text> : null}
        <box border borderStyle="rounded" borderColor="#55456b" paddingX={1} flexDirection="column" flexShrink={0}>
          {composerActive ? <textarea ref={composerRef} onContentChange={() => {
            const value = composerRef.current?.plainText;
            if (value !== undefined && value !== composer) controls.updateComposer(value);
          }} onSubmit={() => void sendPrompt()} keyBindings={[
            { name: "return", action: "submit" }, { name: "return", shift: true, action: "newline" },
          ]} height={Math.min(4, Math.max(1, composer.split("\n").length))}
          placeholder="Ask Code Penguin…  (Enter to send)" focused />
            : <text fg="#8d8797">{composer.split("\n")[0] || "Ask Code Penguin…"}</text>}
          <text fg="#77717f">Enter send · Shift+Enter newline · / commands · Ctrl+P actions · {terminal.width}×{terminal.height}</text>
        </box>
        <text fg={running ? "#c4a7ff" : "#85808e"}>{running ? "● " : "○ "}{status}</text>
      </box>
    </box>
  );
}

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }
function relative(value: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  if (!Number.isFinite(minutes)) return "recent";
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? hours + "h ago" : Math.floor(hours / 24) + "d ago";
}

const renderer = await createCliRenderer({ useMouse: true, exitOnCtrlC: false, exitSignals: ["SIGTERM", "SIGQUIT"] });
const bridge = new BackendBridge();
let root: ReturnType<typeof createRoot>;
const exit = () => {
  root?.unmount();
  renderer.destroy();
  void bridge.close();
};
root = createRoot(renderer);
root.render(<App bridge={bridge} exit={exit} />);
