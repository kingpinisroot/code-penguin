import type { DomQuery, ElFn, RequestFailure } from "./renderer-types.js";

/** One line of the event stream. `closed` ends it. */
type WorkspaceEvent = { projectId: string } & (
  | { type: "ready" | "watch_status"; limited?: boolean; degraded?: boolean }
  | { type: "workspace_changed" | "artifact_changed" | "memory_draft_changed" | "git_changed" }
  | { type: "session_title_changed"; sessionId: string; title: string; titleSource: "auto" | "default" | "user" }
  | { type: "active_project_changed"; activeProjectId: string | null }
  | { type: "closed"; reason: string });

interface WatchDeps {
  projectId: string;
  request: (path: string, method: string, data: undefined, raw: true, signal: AbortSignal) => Promise<Response>;
  status: HTMLElement;
  /** Without an event, everything may have changed. */
  refresh: (event?: WorkspaceEvent) => void;
  syncProject: (changed?: boolean) => unknown;
}

// One authenticated stream per open workbench. Abort also releases the server's watcher.
export function watchWorkspace({ projectId, request, status, refresh, syncProject }: WatchDeps) {
  let stopped = false;
  let controller: AbortController | undefined, retry: ReturnType<typeof setTimeout> | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let limited = false;
  let first = true;
  function message(text: string) {
    status.hidden = !text;
    status.textContent = text;
    limited = Boolean(text);
  }
  function focus() {
    if (limited) refresh();
  }
  function reconnect(ms: number) {
    retry = setTimeout(connect, ms);
  }
  async function connect() {
    if (stopped) return;
    const stream = new AbortController();
    controller = stream;
    const heartbeat = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => stream.abort(), 60000);
    };
    heartbeat();
    try {
      const response = await request(`/api/workbench/events?${new URLSearchParams({ projectId })}`,
        "GET", undefined, true, stream.signal);
      let buffer = "";
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        if (stopped) return;
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line) continue;
          heartbeat();
          const event = JSON.parse(line) as WorkspaceEvent;
          if (event.projectId !== projectId) continue;
          switch (event.type) {
            case "ready":
            case "watch_status":
              message(event.limited || event.degraded ? "Partial live updates · Refresh to check all files" : "");
              if (event.type === "ready") {
                delay = 1000;
                if (!first) refresh();
                first = false;
              }
              break;
            case "workspace_changed":
            case "artifact_changed":
            case "memory_draft_changed":
            case "git_changed":
            case "session_title_changed":
              refresh(event);
              break;
            case "active_project_changed":
              if (projectId !== event.activeProjectId) void syncProject();
              break;
            case "closed":
              if (event.reason === "workspace_changed") {
                first = false;
                void syncProject(true);
                reconnect(0);
              } else {
                message(event.reason === "shutdown" ? "Live updates stopped" : "Workspace removed · Choose a project");
              }
              return;
          }
        }
      }
    } catch (error) {
      if (stopped) return;
      if ((error as RequestFailure).code === "watch_unavailable") {
        message("Live updates unavailable · Refresh manually");
        return;
      }
    } finally {
      clearTimeout(timeout);
      stream.abort();
    }
    if (!stopped) {
      first = false;
      message("Live updates disconnected · Reconnecting…");
      reconnect(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }
  window.addEventListener("focus", focus);
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(timeout);
    controller!.abort();
    window.removeEventListener("focus", focus);
    message("");
  };
}

function score(path: string, query: string) {
  let start = 0, points = -path.length / 100;
  const name = path.lastIndexOf("/") + 1;
  for (const char of query) {
    const i = path.indexOf(char, start);
    if (i < 0) return -Infinity;
    if (i === start) points += 6;
    if (i >= name) points += 4;
    if (!i || "/._-".includes(path[i - 1])) points += 5;
    start = i + 1;
  }
  return points;
}

// The API bounds one response. Bound the full search too, including sparse trees.
const scanLimits = { concurrent: 4, requests: 128, entries: 20000, ms: 10000 };

interface TreeEntry { path: string; type: string; symlink?: boolean; children?: TreeEntry[] }
interface WorkspaceTree { projectId: string; truncated?: boolean; entries: TreeEntry[] }

interface QuickOpenDeps {
  $: DomQuery;
  el: ElFn;
  request: (path: string, method: string, data: undefined, raw: false, signal: AbortSignal) => Promise<WorkspaceTree>;
  choose: (path: string) => void;
  currentProject: () => { id: string } | undefined;
}

export function quickOpen({ $, el, request, choose, currentProject }: QuickOpenDeps) {
  const dialog = $<HTMLDialogElement>("quick-dialog");
  const input = $<HTMLInputElement>("quick-query");
  const list = $("quick-results");
  const count = $("quick-count");
  // A search sets the list state before anything reads it.
  let controller: AbortController | undefined, paths: string[], index: number, matches: string[], frame: number | undefined,
    ranked: Array<{ path: string; rank: number }>, scored: number;
  function cancel() {
    controller?.abort();
    cancelAnimationFrame(frame!);
    frame = 0;
  }
  function close() {
    cancel();
    dialog.close();
  }
  function select(next: number) {
    const rows = list.children;
    if (!rows.length) return;
    rows[index].ariaSelected = "false";
    index = (next + rows.length) % rows.length;
    rows[index].ariaSelected = "true";
    input.setAttribute("aria-activedescendant", rows[index].id);
    rows[index].scrollIntoView({ block: "nearest" });
  }
  function open(path: string) {
    close();
    choose(path);
  }
  function render() {
    frame = 0;
    const query = input.value.toLowerCase().replace(/\s+/g, "");
    const selected = matches?.[index];
    // Only score newly arrived paths until the query changes.
    for (; scored < paths.length; scored++) {
      const path = paths[scored];
      const rank = score(path.toLowerCase(), query);
      if (Number.isFinite(rank)) ranked.push({ path, rank });
    }
    ranked.sort((a, b) => b.rank - a.rank);
    if (ranked.length > 80) ranked.length = 80;
    matches = ranked.map(({ path }) => path);
    index = 0;
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(...matches.map((path, i) => {
      const row = el("div", path, "wb-option");
      row.id = `quick-${i}`;
      row.role = "option";
      row.title = path;
      row.onclick = () => open(path);
      return row;
    }));
    select(Math.max(0, matches.indexOf(selected!)));
  }
  input.oninput = () => {
    cancelAnimationFrame(frame!);
    matches = [];
    ranked = [];
    scored = 0;
    render();
  };
  input.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Enter" && matches[index]) open(matches[index]);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      select(index + (event.key === "ArrowDown" ? 1 : -1));
    }
  };
  dialog.oncancel = cancel;
  // A queued close event can arrive after a new search has started.
  dialog.onclose = () => { if (!dialog.open) cancel(); };
  function search() {
    const projectId = currentProject()?.id;
    if (!projectId || dialog.open || $<HTMLDialogElement>("dialog").open) return;
    cancel();
    controller = new AbortController();
    const { signal } = controller;
    paths = [];
    input.value = "";
    (input.oninput as () => void)();
    dialog.showModal();
    input.focus();

    const queue = [""];
    let running = 0, started = 0, visited = 0;
    let partial = "";
    const deadline = setTimeout(() => finish("time limit reached"), scanLimits.ms);
    signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });

    function progress(done: boolean) {
      count.dataset.partial = String(Boolean(partial));
      count.textContent = [!done && "Searching", `${paths.length} files`, partial && `Partial results (${partial})`]
        .filter(Boolean).join(" · ");
    }
    function finish(reason: string) {
      if (reason) partial = reason;
      progress(true);
      // Stop any remaining fetches, but keep the final render and query active.
      controller!.abort();
    }
    function collect(entries: TreeEntry[]): boolean {
      for (const entry of entries) {
        if (visited === scanLimits.entries) return false;
        visited++;
        if (entry.type === "file") paths.push(entry.path);
        // Directory links can point back to an ancestor.
        else if (entry.symlink) partial ||= "linked folders skipped";
        else if (entry.children) {
          if (!collect(entry.children)) return false;
        } else queue.push(entry.path);
      }
      return true;
    }
    async function load(path: string) {
      const params = new URLSearchParams({ projectId: projectId!, path, depth: "4" });
      try {
        const data = await request(`/api/workspace/tree?${params}`, "GET", undefined, false, signal);
        if (signal.aborted || !dialog.open) return;
        if (data.projectId !== projectId) {
          partial ||= "folder unavailable";
        } else {
          if (data.truncated) partial ||= "tree limit reached";
          const before = paths.length;
          const complete = collect(data.entries);
          if (paths.length > before && !frame) frame = requestAnimationFrame(render);
          if (!complete) return finish("entry limit reached");
        }
      } catch {
        if (signal.aborted || !dialog.open) return;
        partial ||= "folder unavailable";
      }
      running--;
      pump();
    }
    function pump() {
      if (visited === scanLimits.entries && (queue.length || running)) return finish("entry limit reached");
      while (running < scanLimits.concurrent && queue.length && started < scanLimits.requests) {
        running++;
        started++;
        void load(queue.shift()!);
      }
      if (!running) return finish(queue.length ? "request limit reached" : "");
      if (started === scanLimits.requests && queue.length) partial = "request limit reached";
      progress(false);
    }
    pump();
  }
  $("quick-open").onclick = search;
  return close;
}
