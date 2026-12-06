import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createCliRenderer, RGBA, SyntaxStyle } from "@opentui/core";
import { createRoot, useKeyboard, useOnResize, useRenderer } from "@opentui/react";
import { BackendBridge } from "./bridge";
import { runStartOutcome, type RunStartResult, type TuiResponse } from "./protocol";
import { SessionSelection } from "./sessionSelection";

type Project = { id: string; name: string; workspace: string | null };
type SessionMeta = { id: string; title?: string; model: string; updatedAt: string; messageCount: number };
type ChatEvent = { type: string; role?: string; content?: string; tool_calls?: Array<{ name: string; args: Record<string, unknown> }>; name?: string; timestamp?: string };
type LoadedSession = { id: string; projectId?: string; workspace: string; title?: string; model: string; events: ChatEvent[] };
type Approval = { approvalId: string; tool: string; reason: string; args: Record<string, unknown> };
type Init = { projects: Project[]; activeProjectId?: string; provider: string; model: string };

function App({ bridge, exit }: { bridge: BackendBridge; exit: () => void }) {
  const renderer = useRenderer();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [session, setSession] = useState<LoadedSession>();
  const [provider, setProvider] = useState("mock");
  const [model, setModel] = useState("mock");
  const [composer, setComposer] = useState("");
  const [running, setRunning] = useState(false);
  const [streaming, setStreaming] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [activity, setActivity] = useState("");
  const [approval, setApproval] = useState<Approval>();
  const [projectPicker, setProjectPicker] = useState(false);
  const [projectCursor, setProjectCursor] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [status, setStatus] = useState("Starting backend…");
  const [terminal, setTerminal] = useState({ width: 80, height: 24 });
  const projectIdRef = useRef(projectId);
  const modelRef = useRef(model);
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
    setProjectId(id);
  }, [selection]);

  useEffect(() => {
    let active = true;
    const unsubscribe = bridge.onMessage((message: TuiResponse) => {
      if (message.event === "backendClosed") setStatus("Backend disconnected. Restart penguin tui to reconnect.");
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
        const event = message.data as { value?: { providerName?: string; actualModel?: string; requestedModel?: string } };
        if (event.value?.providerName) setProvider(event.value.providerName);
        if (event.value?.actualModel || event.value?.requestedModel) setModel(event.value.actualModel ?? event.value.requestedModel!);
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
      if (message.event === "runFinished") {
        setRunning(false);
        setStreaming("");
        setReasoning("");
        setApproval(undefined);
        const event = message.data as { value?: { sessionId?: string; status?: string; error?: string } };
        setStatus(event.value?.error ?? (event.value?.status === "aborted" ? "Run stopped" : "Ready"));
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
      setProjectPicker(false);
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

  const sendPrompt = useCallback(async () => {
    const text = composer.trim();
    if (text === "/abort") {
      setComposer("");
      await bridge.abortRun().catch((error) => setStatus(messageOf(error)));
      return;
    }
    if (!text || running) return;
    setComposer("");
    if (text.startsWith("/")) {
      const [command, ...args] = text.slice(1).split(/\s+/);
      if (command === "new") { newSession(); return; }
      if (command === "project") { setProjectPicker(true); setProjectCursor(0); return; }
      if (command === "model" && args.length) { setModel(args.join(" ")); setStatus("Model set to " + args.join(" ")); return; }
      if (command === "rename" && session && args.length) {
        const title = args.join(" ").slice(0, 100);
        await bridge.request("renameSession", { sessionId: session.id, title });
        await refreshSessions();
        setStatus("Session renamed");
        return;
      }
      if (command === "delete" && session) { setConfirmDelete(true); return; }
      setStatus("Commands: /new /project /model NAME /rename TITLE /delete /abort");
      return;
    }
    if (!projectId) { setStatus("Choose a project first with Ctrl+P."); return; }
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
        sessionId: selection.current.id, projectId, operationId, prompt: text, model,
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
      } else setStatus("Running " + model);
      await refreshSessions();
    } catch (error) { setRunning(false); setStatus(messageOf(error)); }
  }, [bridge, composer, loadSelected, model, newSession, projectId, refreshSessions, running, selection, session]);

  const approve = useCallback(async (approved: boolean) => {
    if (!approval) return;
    try { await bridge.request("approval", { approvalId: approval.approvalId, approved }); }
    finally { setApproval(undefined); }
  }, [approval, bridge]);

  const deleteCurrent = useCallback(async () => {
    if (!session) return;
    await bridge.request("deleteSession", { sessionId: session.id });
    if (selection.current.id === session.id) { selection.select(); setSession(undefined); }
    setConfirmDelete(false);
    await refreshSessions();
  }, [bridge, refreshSessions, selection, session]);

  const moveSession = useCallback((direction: number) => {
    if (!sessions.length) return;
    const index = sessions.findIndex((item) => item.id === selection.current.id);
    const nextIndex = index < 0 ? 0 : (index + direction + sessions.length) % sessions.length;
    const next = sessions[nextIndex];
    if (next) void chooseSession(next);
  }, [chooseSession, selection, sessions]);

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") { exit(); return; }
    if (key.ctrl && key.name === "p") { setProjectPicker((value) => !value); setProjectCursor(0); return; }
    if (key.ctrl && key.name === "n") { newSession(); return; }
    if (key.ctrl && (key.name === "j" || key.name === "down")) { moveSession(1); return; }
    if (key.ctrl && (key.name === "k" || key.name === "up")) { moveSession(-1); return; }
    if (key.name === "escape") {
      if (projectPicker) setProjectPicker(false);
      else if (confirmDelete) setConfirmDelete(false);
      else if (running) void bridge.abortRun().catch((error) => setStatus(messageOf(error)));
      return;
    }
    if (projectPicker) {
      if (key.name === "down") setProjectCursor((value) => Math.min(projects.length - 1, value + 1));
      if (key.name === "up") setProjectCursor((value) => Math.max(0, value - 1));
      if (key.name === "return" && projects[projectCursor]) void chooseProject(projects[projectCursor]);
      return;
    }
    if (confirmDelete) {
      if (key.name === "y") void deleteCurrent();
      if (key.name === "n" || key.name === "escape") setConfirmDelete(false);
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
        <text fg="#8d8797">Ctrl+P projects · Ctrl+N new</text>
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
          <text fg="#b9a2ee">{provider} · {model}</text>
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
          {projectPicker ? (
            <box border borderStyle="rounded" borderColor="#c4a7ff" paddingX={1} flexDirection="column">
              <text fg="#c4a7ff">Switch project · ↑/↓ then Enter</text>
              {projects.map((item, index) => <text key={item.id} fg={index === projectCursor ? "#eee8f5" : "#918b99"}>
                {(index === projectCursor ? "› " : "  ") + item.name + (item.workspace ? " · " + item.workspace : "")}
              </text>)}
            </box>
          ) : null}
          {confirmDelete ? (
            <box border borderStyle="rounded" borderColor="#e06c75" paddingX={1}>
              <text fg="#e06c75">Delete this session? Press Y to confirm, N to cancel.</text>
            </box>
          ) : null}
        </scrollbox>
        <box border borderStyle="rounded" borderColor="#55456b" paddingX={1} flexDirection="column">
          <input value={composer} onInput={setComposer} onSubmit={() => void sendPrompt()} placeholder="Ask Code Penguin…  (Enter to send)" focused={!approval} maxLength={64000} />
          <text fg="#77717f">Enter send · Ctrl+C quit · /model NAME · /rename TITLE · /delete · terminal {terminal.width}×{terminal.height}</text>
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
