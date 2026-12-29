import type { ToolDisplay, ToolDisplayOutput, ToolDisplayStatus } from "../core/tool-display.js";
import type { HelperAgent } from "./chat-activity.js";
import type { Messages } from "./chat-renderer-messages.js";
import type {
  ChatContent, ChatRendererDeps, SavedActivitiesItem, StreamedItem, TimelineItem, ToolCall, ToolRow, ToolStreams, Turn,
} from "./chat-renderer-types.js";
import type { ActivityModel as ConversationActivity } from "./run-cockpit-ui.js";
import { setLabel, setToolIcon, showExit, toolCells, type LabelOptions } from "./tool-ledger.js";

// What the agent did between its answers: one row for each tool call with its arguments, output
// and test results, for each subagent, and for the activity that other runtimes saved.

/** What the document and pull request tools return. */
interface DocumentResult {
  artifactId?: string;
  draftId?: string;
  title?: string;
  action?: "created" | "updated" | "unchanged";
  url?: string;
  compareUrl?: string;
}

type WorkerState = [label: string, icon: string];

export type ToolRows = ReturnType<typeof mountToolRows>;

export function mountToolRows(deps: ChatRendererDeps, { codeWindow, standaloneCode }: ChatContent,
  { includePlugin, storageNote }: Messages) {
  const {
    el, button, icon, pretty, marked, hljs, codeOnly, displayText, activeRuntime, runtimeNames, runtimeLogo, modelFamilyLogo, stopHelper,
    toolOutcome, screenshotInfo, activityIcons, ansiOutput, appendActivity, elapsedTime, formatDuration, helperDetail, placeDocument,
    presentTense, refreshActivity, sourceLink, testSummary, toolLifecycle,
  } = deps;

  // ---- Output ---------------------------------------------------------------
  function activity(label: string, value: unknown, error = false) {
    const item = el("details", undefined, "activity");
    if (error) item.dataset.error = "";
    item.append(el("summary", label), el("pre", pretty(value) ?? ""));
    return item;
  }

  // Only use a known grammar. Preserve the literal command for selection and copying.
  function toolText(tag: "pre" | "code", text?: string, language?: string, cls?: string) {
    const node = el(tag, text, cls);
    if (typeof text !== "string" || text.length > 24000) return node;
    if (!language && /^\s*[[{]/.test(text)) {
      try { JSON.parse(text); language = "json"; } catch { /* ordinary output */ }
    }
    if (language && hljs.getLanguage(language)) {
      node.innerHTML = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    } else if (tag === "pre" && /error|fail|fatal|warn|pass|success|ok|✔|✖/i.test(text)) {
      const lines = text.split("\n");
      if (lines.length > 500) return node;
      const fragment = document.createDocumentFragment();
      for (const [index, line] of lines.entries()) {
        if (index) fragment.append("\n");
        const status = /^\s*(?:\[)?(error|failed?|fatal|warn(?:ing)?|pass(?:ed)?|success|ok|✔|✖)(?=[\s:\]]|$)/i.exec(line)?.[1];
        if (!status) fragment.append(line);
        else fragment.append(el("span", line, /^warn/i.test(status) ? "ansi-3" : /^(error|fail|fatal|✖)/i.test(status) ? "ansi-1" : "ansi-2"));
      }
      node.replaceChildren(fragment);
    }
    return node;
  }

  // Tool streams are untrusted output. Only format standalone fenced code,
  // never interpret arbitrary stdout as a document or a collection of links.
  function toolResult(text?: string) {
    if (typeof text === "string" && /[\x1b\x9b\x9d]|\r(?!\n)/.test(text)) {
      const pre = ansiOutput(text, el);
      return codeWindow(pre.textContent, "output", false, pre);
    }
    if (typeof text === "string" && /^ {0,3}(?:```|~~~)/m.test(text)) {
      const tokens = marked.lexer(text);
      if (codeOnly(tokens)) {
        const blocks = standaloneCode(tokens);
        blocks.classList.add("tool-result");
        return blocks;
      }
    }
    const pre = toolText("pre", text, undefined, "tool-result");
    return codeWindow(pre.textContent, "output", false, pre);
  }

  // ---- Subagents ------------------------------------------------------------
  function activityStatus(display: Pick<ToolDisplay, "status" | "subagent">): ToolDisplayStatus {
    const status = display.subagent?.status;
    return status === "failed" || status === "stopped" ? status : display.status;
  }

  const workerStates: { running: WorkerState; [phase: string]: WorkerState | undefined } = {
    queued: ["Queued", "details"], running: ["Running", "regenerate"],
    waiting_approval: ["Waiting for approval", "shield"], stopping: ["Stopping", "hand"],
    completed: ["Completed", "check"], failed: ["Failed", "warning"], stopped: ["Stopped", "stop"],
  };

  function helperWorker(row: HTMLDetailsElement, elapsed: HTMLElement, output: HTMLElement) {
    row.className = "helper-worker";
    const heading = row.firstElementChild!;
    heading.removeAttribute("class");
    const title = el("strong");
    const target = el("span", "", "worker-target");
    const background = el("small", "Background", "worker-background");
    const state = el("span", "", "worker-state");
    state.setAttribute("aria-live", "polite");
    const preview = el("span", "", "worker-preview");
    const open = button("Open", () => {
      if (!deps.workbench.activity.openAgent(row.dataset.helperId)) row.open = true;
    }, "quiet-button helper-open-chat");
    const stop = button("Stop", () => void stopHelper(row.dataset.helperId), "quiet-button worker-stop");
    const identity = el("span", "", "worker-identity");
    identity.append(title, background, target);
    heading.replaceChildren(icon("reason"), identity, state, elapsed, open, stop, preview);
    return (agent: HelperAgent) => {
      row.dataset.helperId = agent.id;
      const live = agent.status === "running";
      const phase = live ? agent.state ?? "running" : agent.status;
      const [label, symbol] = workerStates[phase] ?? workerStates.running;
      if (state.textContent !== label) state.replaceChildren(icon(symbol), label);
      row.dataset.state = phase;
      row.dataset.lifecycle = toolLifecycle(phase);
      const logo = modelFamilyLogo(agent.model, agent.name, agent.runtime || "penguin");
      if ((heading.firstElementChild as SVGElement).dataset.runtimeId !== logo) heading.firstElementChild!.replaceWith(runtimeLogo(logo));
      if (title.textContent !== agent.name) title.textContent = title.title = agent.name!;
      const model = [agent.model || agent.runtimeLabel || agent.runtime, agent.effort].filter(Boolean).join(" · ");
      if (target.textContent !== model) target.textContent = target.title = model;
      background.hidden = !agent.background;
      open.ariaLabel = "Open subagent " + agent.name;
      stop.ariaLabel = "Stop subagent " + agent.name;
      if (document.activeElement === stop && (!live || !agent.canStop || phase === "stopping")) open.focus({ preventScroll: true });
      stop.hidden = !live || !agent.canStop;
      stop.disabled = phase === "stopping";
      const latest = agent.entries?.at(-1);
      const progress = agent.activity === "writing" ? latest?.kind === "tool" ? undefined : latest?.text?.slice(-500)
        : latest?.kind === "tool" && agent.activity === latest.name ? latest.display!.summary : undefined;
      preview.textContent = (live ? progress || (agent.activity !== "starting" && agent.activity) || agent.task || label
        : agent.error || agent.summary || agent.task || label).replace(/\s+/g, " ").trim();
      const start = typeof agent.startedAt === "number" ? agent.startedAt : Date.parse(agent.startedAt!);
      if (live) elapsed.dataset.startedAt = String(Number.isFinite(start) ? start - deps.clockOffset : elapsed.dataset.startedAt ?? Date.now());
      const duration = agent.durationMs ?? elapsedTime(elapsed) ?? (Date.parse(String(agent.finishedAt)) - start);
      elapsed.textContent = formatDuration(Math.max(0, duration)) || elapsed.textContent;
      if (!live) delete elapsed.dataset.startedAt;
      if (!live || !output.childElementCount) output.replaceChildren(helperDetail(el, agent, formatDuration));
      refreshActivity(row, el, icon);
    };
  }

  // ---- Tool calls -----------------------------------------------------------
  function toolActivity(call: ToolCall = {}, activity = deps.currentView.activity): ToolRow {
    const row = el("details", undefined, "tool-status");
    if (call.id) row.dataset.callId = call.id;
    const name = call.name ?? call.display?.title ?? "Tool";
    const bash = name === "bash";
    const documentTool = name === "artifactWrite" || name === "proposeMemory";
    const screenshot = name === "browserScreenshot" || call.display?.title === "browserScreenshot";
    const status = el("span", "Queued", "tool-state");
    const elapsed = el("small", undefined, "tool-elapsed");
    const tests = el("span", undefined, "test-summary");
    row.open = deps.transcriptDetail === "Verbose";
    row.dataset.lifecycle = "pending";
    const output = el("div", undefined, "tool-output");
    const badge = el("small", undefined, "tool-server");
    // Draft results carry no title, so a saved call supplies it.
    let documentTitle = documentTool && typeof call.args?.title === "string" ? call.args.title : undefined;
    let summary: string | undefined;
    let args = call.args;
    const fallback = bash ? "command" : /^browser/.test(name) ? "browser" : /mcp/i.test(name) ? "mcp"
      : /grep|glob/.test(name) ? "search" : /read|list/i.test(name) ? "read" : /file|edit|patch|artifact/i.test(name) ? "edit"
        : name === "task" || name === "delegate_task" ? "agent" : "other";
    row.dataset.state = "queued";
    row.dataset.category = row.dataset.repeat = fallback;
    const cells = toolCells(el, icon, activityIcons[fallback], status, elapsed, [badge, tests]);
    const { label } = cells;
    row.append(cells.summary, output);
    function relabel(text: string, options: Partial<LabelOptions> = {}) {
      const category = row.dataset.category!;
      setLabel(el, cells, text, { category, ...(category === "command" ? { action: commandName, render: shellTarget } : {}), ...options });
    }
    const shellTarget = (command: string) => [toolText("code", command, "bash")];
    let commandName = "Bash";
    relabel(screenshot ? "Browser screenshot" : bash ? "Bash" : name, bash ? { action: "Bash", render: undefined } : {});

    // The assistant proposes calls before tool_start. Wait for the safe display
    // before showing arguments. Legacy events without one still have a fallback.
    function describe(input = args) {
      args = input;
      if (documentTool) {
        documentTitle ??= input?.title as string | undefined;
        return;
      }
      output.replaceChildren();
      if (!input || screenshot) return;
      if (bash && input.command) {
        relabel(displayText(input.command), { action: "Bash", literal: true, render: shellTarget });
      } else {
        const safe = name === "browserFill" ? { ...input, value: "[hidden]" } : input;
        if (name === "grep") relabel(["grep", input.pattern, input.path].filter(Boolean).join(" "));
        output.append(el("h3", "Arguments"), toolText("pre", pretty(safe), "json"));
      }
    }
    function showStreams(streams: ToolStreams) {
      const texts: string[] = [];
      for (const key of ["stdout", "stderr", "output"] as const) {
        const stream = streams[key];
        const text = typeof stream === "string" ? stream : stream?.text;
        if (!text) continue;
        texts.push(text);
        const result = toolResult(text);
        (result.querySelector<HTMLElement>(".tool-result") ?? result).dataset.stream = key;
        output.append(el("h3", key), result);
        if ((stream as ToolDisplayOutput).truncated) output.append(el("small", "Output shortened · " + (stream as ToolDisplayOutput).bytes + " bytes reported"));
      }
      tests.replaceChildren();
      tests.title = "";
      if (row.dataset.category !== "command") return;
      const counts = testSummary(texts.join("\n"));
      if (!counts) return;
      const totals = () => [el("span", counts.passed + " passed", "wb-plus"), " · ",
        el("span", counts.failed + " failed", counts.failed ? "wb-minus" : undefined),
        ...(counts.skipped ? [" · " + counts.skipped + " skipped"] : [])];
      tests.append(...totals());
      tests.title = "Tests · " + tests.textContent;
      const card = el("div", undefined, "test-card");
      card.dataset.result = counts.failed ? "failed" : "passed";
      const numbers = el("span");
      numbers.append(...totals());
      card.append(icon(counts.failed ? "warning" : "check"), el("strong", counts.failed ? "Tests failed" : "Tests passed"), numbers);
      if (Number.isFinite(counts.durationMs)) card.append(el("small", formatDuration(counts.durationMs)));
      output.prepend(card);
    }
    let worker: ((agent: HelperAgent) => void) | undefined, helper: HelperAgent | undefined;
    function showHelper(agent: HelperAgent) {
      helper = agent;
      worker ??= helperWorker(row, elapsed, output);
      worker(agent);
    }
    function set(text: string, content?: unknown, failed = false, detail?: string | false, durationMs?: number) {
      if (worker) {
        if (helper!.status === "running" && ["Stopped", "Interrupted"].includes(text)) {
          showHelper({ ...helper!, status: "stopped", error: text });
        }
        return;
      }
      status.textContent = [text, detail].filter(Boolean).join(" · ");
      row.dataset.state = failed ? "failed" : text.toLowerCase();
      const before = row.dataset.lifecycle;
      row.dataset.lifecycle = toolLifecycle(row.dataset.state);
      const spent = elapsedTime(elapsed);
      const { lifecycle } = row.dataset;
      // "Ran npm test" only once it has. A label changes with the state, not on every update.
      const active = ["pending", "running"].includes(lifecycle!);
      if (summary && (active || ["pending", "running"].includes(before!))) relabel(active ? presentTense(summary) : summary);
      showExit(el, cells, detail, active);
      delete elapsed.dataset.elapsedMs;
      if (lifecycle === "running") elapsed.dataset.startedAt ??= String(Date.now() - (spent ?? 0));
      else delete elapsed.dataset.startedAt;
      // Waiting for approval pauses the timer.
      if (lifecycle === "pending" && spent !== undefined) elapsed.dataset.elapsedMs = String(spent);
      elapsed.textContent = formatDuration(durationMs ?? spent ?? (lifecycle === "running" ? 0 : undefined)) || elapsed.textContent;
      if (content !== undefined && !screenshot) {
        const result = output.querySelector(".tool-result");
        if (result) (result.closest(".shard") ?? result).replaceWith(toolResult(pretty(content)));
        else output.append(el("h3", failed ? "Error" : "Result"), toolResult(pretty(content)));
        output.querySelector(".storage-note")?.remove();
        output.append(...storageNote(content));
      }
      refreshActivity(row, el, icon);
    }
    function update(display: ToolDisplay, content?: unknown) {
      args = undefined;
      const agent = display.subagent;
      if (agent) {
        const id = (agent.id || helper?.id || call.id)!;
        const saved = activity.agents.get(id);
        showHelper({ id, durationMs: display.durationMs, error: display.error, ...agent, status: activityStatus(display), ...saved });
        for (const source of display.sources ?? []) output.append(sourceLink(el, source));
        output.append(...storageNote(content));
        return;
      }
      if (worker) return;
      row.dataset.category = display.category ?? fallback;
      row.dataset.repeat = display.mcp ? "mcp" : row.dataset.category;
      setToolIcon(row, icon, activityIcons[row.dataset.category] ?? "plugin");
      summary = display.summary;
      if (display.kind === "command") commandName = display.title || "Bash";
      if (display.command && !display.summary) relabel(display.command, { action: commandName, literal: true, render: shellTarget });
      else relabel(display.summary || display.title);
      badge.textContent = display.mcp?.server ?? "";
      badge.title = display.mcp ? display.mcp.server + " / " + display.mcp.tool : "";
      output.replaceChildren();
      function field(title: string, text: string, shortened?: boolean) {
        output.append(el("h3", title), toolText("pre", text, title === "Command" ? "bash" : undefined));
        if (shortened) output.append(el("small", title + " shortened"));
      }
      if (display.command && display.summary) field("Command", display.command, display.commandTruncated);
      if (display.cwd) field("Working directory", display.cwd);
      if (display.mcp) field("Tool", display.mcp.server + " / " + display.mcp.tool);
      for (const input of display.input ?? []) {
        field(input.label || input.name, input.value, input.truncated);
      }
      if (display.inputOmitted) output.append(el("small", display.inputOmitted +
        (display.inputOmitted === 1 ? " more argument hidden" : " more arguments hidden")));
      const state = activityStatus(display);
      const text = display.timedOut ? "Timed out" : state[0].toUpperCase() + state.slice(1);
      set(text, undefined, state === "failed" && !display.timedOut,
        Number.isInteger(display.exitCode) ? "exit " + display.exitCode : !screenshot && display.outcome,
        display.durationMs);
      showStreams(display);
      for (const source of display.sources ?? []) output.append(sourceLink(el, source));
      if (!screenshot && display.error) field("Error", display.error);
      if (display.durationMs != null) output.append(el("small", formatDuration(display.durationMs)));
      if (screenshot) showCapture(content, display.outcome);
      if (!output.childElementCount) output.append(el("small", display.title + " · " + text));
      output.append(...storageNote(content));
    }
    function showCapture(content: unknown, outcome?: string) {
      const note = screenshotInfo(content, outcome);
      // Keeps the row's action, with the size of the picture behind its name.
      if (note) relabel("Browser screenshot", { render: target => [target, el("small", note)] });
    }
    function documentResult(content: unknown) {
      if (!documentTool && name !== "git_pull_request") return;
      let result = content as string | DocumentResult | null | undefined;
      if (typeof result === "string") {
        try { result = JSON.parse(result) as DocumentResult | null; } catch { return; }
      }
      if (name === "git_pull_request") {
        const url = result?.compareUrl ?? result?.url;
        if (/^https:\/\//i.test(url!) && !output.querySelector(".activity-source")) {
          output.append(sourceLink(el, { title: "Open pull request in browser", url: url! }));
        }
        return;
      }
      if (!result?.artifactId && !result?.draftId) return;
      documentTitle = result.title || documentTitle;
      const change = result.draftId ? undefined : ["updated", "unchanged"].includes(result.action!) ? result.action : "created";
      const title = result.draftId ? "Suggested a memory note: " : { updated: "Updated artifact ", unchanged: "Kept artifact ", created: "Created artifact " }[change!];
      const documentName = (documentTitle || result.draftId || result.artifactId)!;
      relabel(summary || title + documentName);
      const card = el("div", undefined, "document-card");
      const text = el("div");
      text.append(el("strong", documentName), el("small", result.draftId ? "Suggested memory note" : "Artifact " + change));
      const go = button(result.draftId ? "Review" : "Open", () => deps.workbench.docs.navigate(result.artifactId, result.draftId));
      go.ariaLabel = go.textContent + " " + documentName;
      card.append(icon(result.draftId ? "memory" : "artifacts"), text, go);
      placeDocument(row, (result.draftId || result.artifactId)!, card);
    }
    return { row, describe, bash, set, update, showHelper, showStreams, documentResult, showCapture: screenshot && showCapture };
  }

  function finishTool(tool: ToolRow, content: unknown, changes?: unknown, display?: ToolDisplay) {
    if (display) tool.update(display, content);
    else {
      tool.describe();
      const { label, detail, output } = toolOutcome(content, tool.bash);
      const streams = tool.bash && output !== undefined;
      tool.set(label, streams ? undefined : content, label === "Failed", tool.showCapture ? undefined : detail);
      if (streams) tool.showStreams((typeof content === "string" ? JSON.parse(content) : content) as ToolStreams);
      if (tool.showCapture) tool.showCapture(content, detail);
    }
    tool.documentResult(content);
    tool.finished = true;
    if (tool.row.dataset.state === "completed" && !tool.row.querySelector(".wb-artifact")) deps.workbench.artifact(tool.row, changes);
  }

  // ---- Saved activity -------------------------------------------------------
  // Vendor transcripts store one text summary per run. Keep the richer rows
  // already on screen when that same saved event is rendered after a run.
  function activityKey(item: Pick<TimelineItem, "id" | "timestamp">) {
    return JSON.stringify([item.id, item.timestamp]);
  }

  function runtimeActivity(item: StreamedItem, activity?: ConversationActivity) {
    const tool = toolActivity({ id: item.id, name: runtimeNames[item.runtime ?? activeRuntime()] + " activity" }, activity);
    if (!item.display) tool.row.dataset.recorded = "";
    if (item.display) tool.update(item.display, item.content);
    else tool.set(item.runtimeInterrupted ? "Interrupted" : "Recorded", item.content);
    return tool.row;
  }

  function appendSavedActivities(item: SavedActivitiesItem, block: HTMLElement, turn: Turn, activity?: ConversationActivity) {
    // Saved runtime output has no per-output IDs or unambiguous delimiters.
    // Share one log across the rows, without guessing which lines belong to whom.
    const log = el("details", undefined, "tool-log");
    const pre = ansiOutput(item.content ?? "", el);
    const saved = [codeWindow(pre.textContent, "log", false, pre), ...storageNote(item.content)];
    log.append(el("summary", "Saved run output"), ...saved);
    let group: HTMLDetailsElement | undefined;
    const helpers = new Set<string>();
    for (const { id, display } of item.activities) {
      if (display.subagent) {
        const helperId = display.subagent.id || id;
        if (helpers.has(helperId)) continue;
        helpers.add(helperId);
      }
      const tool = toolActivity({ id, display }, activity);
      tool.update(display);
      if (activityStatus(display) === "running") tool.set("Interrupted");
      if (item.content) {
        const output = tool.row.querySelector(".tool-output")!;
        if (item.activities.length === 1) output.append(...saved);
        else output.append(button("View saved run output", () => {
          const history = log.closest<HTMLDetailsElement>(".tool-group");
          if (history) history.open = true;
          log.open = true;
          (log.firstElementChild as HTMLElement).focus();
        }, "quiet-button"));
      }
      group = appendActivity(block, tool.row, el, icon);
      includePlugin(turn, { id, display }, group);
    }
    // Helper rows stand below their tool history. One without other tools is hidden, so the output goes below the helpers.
    if (item.content && item.activities.length > 1) (group!.classList.contains("helpers-only") ? block : group!).append(log);
    return group;
  }

  return { activity, activityStatus, toolActivity, finishTool, activityKey, runtimeActivity, appendSavedActivities };
}
