import { createApprovalFields, type Question, type ReadField, type SchemaField } from "./approval-fields.js";
import { mountApprovalInbox, type ApprovalInboxDeps } from "./approval-inbox-ui.js";
import { shortcut } from "./commands.js";
import type { ApiRequest } from "./api-client.js";
import type { ApprovalRisk } from "./approval-cache.js";
import type { ButtonFn, DomQuery, ElFn, IconFn, InboxItem, NoticeFn, RequestFailure } from "./renderer-types.js";
import { allowLocked, revealRequest } from "./request-dock-ui.js";
import type { DockPhase } from "./request-dock-state.js";
import { dockOf } from "./run-cockpit-dock.js";
import type { CockpitView } from "./run-cockpit-ui.js";
import type { PendingApproval, RunSummary } from "./run-registry.js";

/** Tool arguments come from the agent. Named fields are those a card reads for a known tool or request kind. */
interface ApprovalArgs extends Record<string, unknown> {
  questions?: Question[];
  mode?: string;
  serverName?: string;
  url?: string;
  requestedSchema?: { type?: string; properties?: Record<string, SchemaField>; required?: string[] };
  message?: string;
  stat?: { files: number; additions: number; deletions: number };
  files?: { status: string; path: string }[];
  branch?: string;
  remote?: string;
  remoteBranch?: string;
  base?: string;
  head?: string;
  ahead?: number;
  setsUpstream?: boolean;
  setUpstream?: boolean;
  title?: string;
  body?: string;
  compareUrl?: string;
  /** The project's Git hooks this step runs, and where (agent-git.ts). */
  hooks?: { names: string[]; folder: string; place: "sandbox" | "host" };
}

/** What a commit or push card says about the project's Git hooks, as text and class; outside the sandbox it is a warning. */
function hooksNote({ hooks }: ApprovalArgs): [text: string, className: string] | undefined {
  if (!hooks || !Array.isArray(hooks.names) || !hooks.names.length) return undefined;
  const which = `This project's Git hooks (${hooks.names.join(", ")} in ${hooks.folder})`;
  return hooks.place === "sandbox" ? [`${which} run in the sandbox.`, "muted"]
    : [`${which} run outside the sandbox, with your account's rights. Check them before allowing this.`, "approval-warning"];
}

/** An approval from the inbox or the run stream. Stream events carry fewer fields and the original arguments. */
interface ApprovalRequest extends Partial<Omit<PendingApproval, "id" | "tool" | "args" | "redacted" | "risk">> {
  id: string;
  tool: string;
  args?: ApprovalArgs;
  redacted?: boolean;
  risk?: ApprovalRisk;
  /** `secrets` when Penguin itself keeps the answers. */
  form?: string;
}
interface ApprovalDecision {
  id: string;
  runId: string;
  allow: boolean;
  remember: boolean;
  answers?: Record<string, unknown>;
  content?: Record<string, unknown>;
  instruction?: string;
}

/** The run a card belongs to. A run without a view in this window has only its ID. */
interface ApprovalOwner { id?: string | null; sessionId?: string | null; projectId?: string | null }
interface ApprovalTarget extends Omit<ApprovalOwner, "id"> { runId: string; approvalId: string }

interface ApprovalsDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  state: ApprovalInboxDeps["state"];
  outcomes: ApprovalInboxDeps["outcomes"];
  approvalCache: ApprovalInboxDeps["cache"];
  /** Whether the lanes allow an answer to this request of the focused chat now. */
  mayReply: (requestId: string, runId: string) => boolean;
  request: ApiRequest;
  notice: NoticeFn;
  pretty: (value: unknown) => string;
  codeLines: (text: string, language: string, kind: string) => HTMLElement;
  formatModelName: (name: string) => string;
  runs: Map<string, CockpitView>;
  updateRunCount: (id: string, count: number) => void;
  updateTimers: () => void;
  restoredStatus: (view: CockpitView) => void;
  renderSessions: () => void;
  runTitle: (run: ApprovalRequest | RunSummary) => string;
  focusRun: (target: ApprovalTarget, permissions?: boolean) => Promise<unknown>;
  closeSidebar: () => void;
  focusComposer: (options?: FocusOptions) => void;
  readonly currentView?: ApprovalOwner;
  readonly runSummaries: RunSummary[];
  clockOffset: number;
  readonly workbench: { exitBrowserFullscreen: () => void; dismissOverlay: () => void };
  readonly onInboxUpdate?: () => void;
}

export function mountApprovals(deps: ApprovalsDeps) {
  const {
    $, el, button, icon, state, request, notice, pretty, codeLines, formatModelName, runs,
    updateRunCount, updateTimers, restoredStatus, renderSessions, runTitle, focusRun, closeSidebar, focusComposer,
  } = deps;
  const { setSecretVisibility, questionField, schemaField } = createApprovalFields({ el, button, icon });

  /** Tells the chat's dock what is happening to a request. Only the server's event closes it. */
  function dockPhase(runId: string | null | undefined, id: string, phase: DockPhase) {
    const owner = runs.get(runId!);
    if (owner) dockOf(owner).setPhase(id, phase);
  }

  let inboxItems: InboxItem[] = [];
  let inboxGeneration = 0;
  let inboxAllowAfter = 0;
  let chatDecisionAfter = 0;
  let chatAllowAfter = 0;
  const inbox = $<HTMLDialogElement>("approval-inbox");

  function updateApprovalMeta(panel: HTMLElement, data: ApprovalRequest) {
    const batch = panel.querySelector(".approval-batch")!;
    batch.textContent = data.batchCount! > 1 ? data.batchIndex + " of " + data.batchCount : "";
  }

  const pollErrors = new Map<string, string>();
  const deciding = new Set<string>();

  function clearPollError(key: string) {
    const message = pollErrors.get(key);
    if (!message) return;
    pollErrors.delete(key);
    if ($("approval-feedback").textContent === message) $("approval-feedback").textContent = "";
    if ($("alert").firstElementChild!.textContent === message) $("alert").hidden = true;
  }

  function pollError(key: string, message: string) {
    if (pollErrors.get(key) === message) return;
    pollErrors.set(key, message);
    if (inbox.open) $("approval-feedback").textContent = message;
    else notice(message);
  }

  const inboxUi = mountApprovalInbox({
    $, el, button, notice, state, runs, outcomes: deps.outcomes, cache: deps.approvalCache, updateTimers,
    items: () => inboxItems,
    card: data => approve(data, runs.get(data.runId!) ?? { id: data.runId! }, removeInboxItem, true),
    updateMeta: updateApprovalMeta,
    focusRun: target => focusRun({ approvalId: "", runId: "", ...target }),
    lockAllow: () => { inboxAllowAfter = performance.now() + 500; },
  });

  function renderInbox(advance = false) {
    const count = inboxItems.length;
    updateRunCount("approval-count", count);
    $("approval-inbox-open").hidden = !count;
    $("approval-inbox-open").setAttribute("aria-label", "Approval inbox · " + count + " pending");
    inboxUi.render(advance);
    deps.onInboxUpdate?.();
  }

  function removeInboxItem(id: string) {
    inboxGeneration++;
    inboxItems = inboxItems.filter(item => item.id !== id);
    const focused = document.activeElement!;
    renderInbox(deciding.has(id) && (focused === document.body || focused.closest<HTMLElement>(".approval")?.dataset.requestId === id));
  }

  function syncRestoredApprovals(view: CockpitView, items: InboxItem[]) {
    const countChanged = view.pendingApprovals !== items.length;
    dockOf(view).retain(items.map(item => item.id));
    for (const [id, entry] of view.approvals) {
      if (!items.some(item => item.id === id)) {
        entry.panel.remove();
        view.approvals.delete(id);
      }
    }
    for (const data of items) {
      dockOf(view).open(data);
      if (view.approvals.has(data.id)) continue;
      const panel = approve(data, view, removeInboxItem);
      view.approval.append(panel);
      view.approvals.set(data.id, { panel });
    }
    view.pendingApprovals = items.length;
    if (countChanged) {
      restoredStatus(view);
      renderSessions();
    }
  }

  async function refreshInbox() {
    const generation = ++inboxGeneration;
    try {
      const { approvals, now } = await request<{ approvals: InboxItem[]; now?: number }>("/api/approvals", "GET", undefined, false, AbortSignal.timeout(8000));
      if (generation !== inboxGeneration) return;
      if (now) deps.clockOffset = now - Date.now();
      inboxItems = approvals;
      for (const view of runs.values()) {
        if (view.restored) {
          const pending = approvals.filter(item => item.runId === view.id);
          if (pending.length || view.approvals.size) syncRestoredApprovals(view, pending);
        }
        for (const data of approvals) {
          const panel = view.approvals.get(data.id)?.panel;
          if (panel) updateApprovalMeta(panel, data);
        }
      }
      renderInbox();
      updateTimers();
      clearPollError("approvals");
    } catch (error) {
      if (generation === inboxGeneration) pollError("approvals", "Could not load approvals. " + (error as Error).message);
    }
  }

  $("approval-inbox-open").onclick = () => {
    deps.workbench.exitBrowserFullscreen();
    $("approval-feedback").textContent = pollErrors.get("approvals") ?? pollErrors.get("runs") ?? "";
    inbox.showModal();
    renderInbox(true);
    void refreshInbox();
  };
  $("approval-inbox-close").onclick = () => inbox.close();
  inbox.addEventListener("close", () => {
    // Native dialog focus restoration fails if the last decision hid the opener.
    if (document.activeElement !== document.body) return;
    if (!$("approval-inbox-open").hidden) $("approval-inbox-open").focus();
    else if (state.view === "chat") focusComposer();
    else $("run-cockpit-open").focus();
  });

  function approvalPanels(view: ApprovalOwner, id: string) {
    return [runs.get(view.id!)?.approvals.get(id)?.panel, ...inboxUi.panels(id)].filter(Boolean) as HTMLFormElement[];
  }

  /**
   * Moves the focus to a waiting request of the open chat: the one with this ID, otherwise the oldest.
   * It always lands on Deny. Every card has that button and it comes first, so Enter never allows
   * anything here. Allow also stays off for a moment, for keys that were meant for the composer.
   */
  function focusApproval(id?: string): boolean {
    const waiting = runs.get(deps.currentView?.id ?? "")?.approvals ?? new Map<string, { panel: HTMLElement }>();
    const denies = [...waiting].filter(([key]) => id === undefined || key === id)
      .map(([, { panel }]) => panel.querySelector<HTMLElement>('[data-action="deny"]:enabled')).filter(item => item !== null);
    const deny = denies.find(item => item.closest("form")!.dataset.queued === undefined) ?? denies[0];
    if (!deny) return false;
    chatAllowAfter = performance.now() + 500;
    revealRequest(deny.closest("form")!);
    deny.focus({ preventScroll: true });
    deny.closest("form")!.scrollIntoView({ block: "nearest" });
    return true;
  }

  function approve(data: ApprovalRequest, view: ApprovalOwner, expired: (id: string) => void, inInbox = false): HTMLFormElement {
    if (!inInbox && view === deps.currentView && state.view === "chat" && document.querySelector("main")!.inert) {
      // A click aimed at the drawer must not decide any newly exposed request.
      chatDecisionAfter = performance.now() + 500;
      deps.workbench.dismissOverlay();
      closeSidebar();
    }
    const panel = el("form", undefined, "approval");
    panel.dataset.requestId = data.id;
    panel.dataset.runId = view.id!;
    panel.dataset.tool = data.tool;
    const body = el("div", undefined, inInbox ? "dock-body inbox-card-detail" : "dock-body");
    const meta = el("div", undefined, "approval-meta");
    meta.append(el("span", undefined, "approval-batch"));
    if (Number.isFinite(data.expiresAt)) {
      const countdown = el("span", undefined, "approval-countdown");
      countdown.dataset.expiresAt = String(data.expiresAt);
      countdown.dataset.duration = String(Math.max(1000, data.expiresAt! - (Number.isFinite(data.createdAt) ? data.createdAt! : Date.now() + deps.clockOffset)));
      meta.append(countdown);
    }
    body.append(meta);
    panel.autocomplete = "off";
    panel.dataset.kind = data.kind ?? "approval";
    const fields = new Map<string, ReadField>();
    const input = data.kind === "input";
    const elicitation = data.kind === "elicitation";
    const gitAction = ["git_commit", "git_push", "git_pull_request"].includes(data.tool);
    const remember = !gitAction && data.kind === "permission";
    const args: ApprovalArgs = data.args ?? {};
    const urlMode = elicitation && args.mode === "url";
    const gitTitle = gitAction && ({ git_commit: "Commit changes?", git_push: "Push branch?", git_pull_request: "Open pull request?" } as Record<string, string>)[data.tool];
    const head = el("header", undefined, "dock-head");
    const title = gitTitle || (input ? data.tool : elicitation ? "Request from " + (args.serverName || data.tool)
      : data.kind === "permission" ? "Permission request" : "Approval required");
    // "1 / N" while more requests wait behind this one (request-dock-ui.ts).
    const queue = el("span", undefined, "dock-queue");
    queue.hidden = true;
    head.append(el("span", title, "dock-title"), el("span", input ? "" : data.tool, "dock-tool"), queue);
    panel.append(head, body);
    updateApprovalMeta(panel, data);
    if (data.reason) body.append(el("p", data.reason));
    const risk = data.risk;
    // Only the live chat can show the original arguments. Replayed cards are redacted too.
    const hiddenContent = risk?.signals?.includes("hidden-content");
    const denyOnly = hiddenContent && (inInbox || data.redacted || data.truncated);
    if (risk) {
      const badge = el("strong", formatModelName(risk.level) + " risk · " + risk.summary, "approval-risk");
      badge.dataset.level = risk.level;
      body.append(badge);
      if (risk.command) body.append(el("pre", [risk.cwd, "$ " + risk.command].filter(Boolean).join("\n"), "approval-command"));
      if (risk.paths?.length) body.append(el("p", risk.paths.join(", ") + (risk.pathsTruncated ? " …" : "")));
      if (risk.diffStat) {
        const { files, additions, deletions } = risk.diffStat;
        body.append(el("p", files + " files · +" + additions + (deletions == null ? "" : " / −" + deletions)));
      }
    } else if (data.summary) body.append(el("p", data.summary));
    if (data.truncated || risk?.pathsTruncated) {
      body.append(el("small", (data.redacted ? "Redacted · " : "") + "Some details were truncated.", "muted"));
    } else if (data.redacted) body.append(el("small", "Sensitive values are redacted.", "muted"));
    let valid = !denyOnly;
    // A summary alone is not enough to allow a tool from outside its chat.
    if (inInbox && data.args === undefined && !risk?.command && !input && !elicitation) {
      valid = false;
      body.append(el("p", "The details are not available here. Jump to the chat to decide.", "approval-warning"));
    }
    try {
      if (input) {
        if (!Array.isArray(args.questions) || !args.questions.length) throw new Error("Missing questions.");
        for (const q of args.questions) fields.set(q.id, questionField(body, q));
      } else if (gitAction && !hiddenContent) {
        const hooks = hooksNote(args);
        if (data.tool === "git_commit" && args.stat && Array.isArray(args.files)) {
          const { files, additions, deletions } = args.stat;
          if (args.branch) body.append(el("strong", "Branch · " + args.branch));
          body.append(el("pre", args.message, "approval-command"),
            el("strong", files + (files === 1 ? " file" : " files") + " · +" + additions + " / −" + deletions),
            el("pre", args.files.map(file => file.status + "  " + file.path).join("\n")));
          if (files > args.files.length) body.append(el("small", "Showing the first " + args.files.length + " files.", "muted"));
          if (hooks) body.append(el("p", ...hooks));
        } else {
          if (data.tool !== "git_commit") {
            body.append(el("p", "This shares work outside your computer. Check the destination before allowing it.", "approval-warning"));
            const push = data.tool === "git_push";
            const destination = [args.remote, push ? args.remoteBranch : args.base].filter(Boolean).join("/");
            body.append(el("strong", [args.head ?? args.branch, destination].filter(Boolean).join(" → ")));
            const description = push ? [args.url, Number.isInteger(args.ahead) && args.ahead + (args.ahead === 1 ? " commit ahead" : " commits ahead"),
              (args.setsUpstream || args.setUpstream) && "Set upstream"] : [args.title, args.body, args.compareUrl];
            body.append(el("pre", description.filter(Boolean).join("\n"), "approval-command"));
            if (hooks) body.append(el("p", ...hooks));
          }
          const details = el("details", undefined, "approval-raw");
          details.open = data.tool === "git_commit";
          details.append(el("summary", "Show arguments"), el("pre", pretty(args)));
          body.append(details);
        }
      } else if (urlMode) {
        const url = new URL(args.url!);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("Unsafe request URL.");
        body.append(el("p", "Check the destination before opening it in your browser."), el("code", url.href),
          button("Copy URL", () => navigator.clipboard.writeText(url.href).catch(() => notice("Could not copy the URL."))));
      } else if (elicitation) {
        const schema = args.requestedSchema;
        if (schema?.type !== "object" || !schema.properties) throw new Error("Unsupported request form.");
        for (const [key, field] of Object.entries(schema.properties)) {
          fields.set(key, schemaField(body, key, field, schema.required?.includes(key) ?? false));
        }
      } else {
        // Only preview live input. Fold the raw arguments once the preview
        // already shows every one of them unchanged.
        const shown = new Set<string>();
        if (!inInbox && !data.redacted && !data.truncated) {
          if (risk?.command && risk.command === args.command) shown.add("command");
          if (risk?.cwd && risk.command) for (const key of ["cwd", "workdir"]) if (args[key] === risk.cwd) shown.add(key);
          if (!risk?.pathsTruncated) for (const key of ["path", "filePath"]) if (risk?.paths?.includes(args[key] as string)) shown.add(key);
          const diff = typeof args.patch === "string" ? args.patch :
            typeof args.oldString === "string" && typeof args.newString === "string"
              ? "-" + args.oldString.replaceAll("\n", "\n-") + "\n+" + args.newString.replaceAll("\n", "\n+") : "";
          if (diff && diff.length <= 48000) {
            const preview = el("pre", undefined, "approval-diff");
            preview.append(codeLines(diff, "diff", "diff"));
            body.append(preview);
            for (const key of typeof args.patch === "string" ? ["patch"] : ["oldString", "newString"]) shown.add(key);
          }
          if (!risk?.command && typeof args.command === "string") {
            body.append(el("pre", args.command, "approval-command"));
            shown.add("command");
          }
        }
        const raw = el("pre", pretty(args), "approval-arguments");
        const keys = Object.keys(args);
        if (keys.length && !hiddenContent && keys.every(key => shown.has(key))) {
          const details = el("details", undefined, "approval-raw");
          details.append(el("summary", "Show arguments"), raw);
          body.append(details);
        } else body.append(raw);
      }
    } catch (error) {
      valid = false;
      body.append(el("p", (error as Error).message));
    }
    // In the inbox the decisions sit beside Skip and Next, in a group of their own.
    const controls = el(inInbox ? "span" : "div", undefined, "row-actions");
    /** A decision button. In the inbox it names its key. */
    function decision(label: string, key: string, run: () => unknown, className?: string) {
      const control = button(inInbox ? undefined : label, run, className);
      if (inInbox) {
        const hint = el("kbd", key);
        hint.ariaHidden = "true";
        control.append(el("span", label), hint);
      }
      return control;
    }
    const setDecisionLabel = (control: Element, label: string) => { (control.querySelector("span") ?? control).textContent = label; };
    const instruction = el("input", undefined, "approval-instruction");
    instruction.name = "instruction";
    instruction.placeholder = data.requester
      ? "Deny with instruction for the lead agent (optional)"
      : "Deny with instruction (optional)";
    instruction.setAttribute("aria-label", instruction.placeholder);
    instruction.maxLength = 32768;
    if (!input && !elicitation && !denyOnly) {
      instruction.oninput = () => {
        const deny = controls.querySelector('[data-action="deny"]');
        if (deny) setDecisionLabel(deny, instruction.value.trim() ? "Deny with instruction" : "Deny");
      };
      body.append(instruction);
      if (data.requester) {
        body.append(el("small", `The ${data.requester} requested approval. Your instruction goes only to the lead agent.`, "muted"));
      }
    }
    if (hiddenContent) {
      const warning = el("p", inInbox ? "Part of this command is hidden - review it in the chat."
        : denyOnly ? "Part of this command is hidden. You can only deny this request."
          : "The command preview is incomplete. Review the full arguments above before allowing it.", "approval-warning");
      warning.setAttribute("role", "alert");
      body.append(warning);
    }
    const failure = el("p", undefined, "approval-error");
    failure.setAttribute("role", "alert");
    async function decide(allow: boolean, rememberChoice = remember, focusedShortcut = false) {
      if (!inInbox && performance.now() < chatDecisionAfter) return;
      if (!inInbox && !deps.mayReply(data.id, view.id!)) return;
      if (allow && !focusedShortcut && (performance.now() < (inInbox ? inboxAllowAfter : chatAllowAfter) || allowLocked(panel))) return;
      if (deciding.has(data.id) || panel.hidden || allow && (!valid || !panel.reportValidity())) return;
      const payload: ApprovalDecision = { id: data.id, runId: view.id!, allow, remember: allow && Boolean(rememberChoice) };
      if (allow && (input || elicitation && !urlMode)) {
        payload[input ? "answers" : "content"] = Object.fromEntries(Array.from(fields, ([key, read]): [string, unknown] => [key, read()]));
      }
      const returnToPrompt = !inInbox && controls.contains(document.activeElement);
      deciding.add(data.id);
      dockPhase(view.id, data.id, "deciding");
      for (const copy of approvalPanels(view, data.id)) {
        for (const field of copy.querySelectorAll(".secret-field")) setSecretVisibility(field, false);
        for (const control of copy.querySelectorAll<HTMLButtonElement>(".row-actions button:not(.inbox-jump), .secret-toggle")) control.disabled = true;
      }
      try {
        if (!allow && instruction.value.trim()) payload.instruction = instruction.value.trim();
        const decision = await request<{ instruction?: { status?: string } } | undefined>("/api/approval", "POST", payload);
        if (decision?.instruction?.status === "not_delivered") {
          const message = "Denied. This run could not accept your instruction.";
          if (inbox.open) $("approval-feedback").textContent = message;
          notice(message, "warning");
        }
        removeInboxItem(data.id);
        for (const copy of approvalPanels(view, data.id)) {
          copy.reset();
          delete copy.dataset.queued;
          copy.hidden = true;
        }
        void refreshInbox();
      } catch (error) {
        if ((error as RequestFailure).code === "approval_expired") {
          dockPhase(view.id, data.id, "expired");
          expired(data.id);
          if (inbox.open) $("approval-feedback").textContent = (error as Error).message;
          else notice((error as Error).message, "warning");
          void refreshInbox();
        } else {
          dockPhase(view.id, data.id, "open");
          for (const copy of approvalPanels(view, data.id)) {
            copy.querySelector(".approval-error")!.textContent = (error as Error).message;
            if (copy.querySelector(".approval-countdown")?.textContent === "Expired") continue;
            for (const control of copy.querySelectorAll<HTMLButtonElement>(".row-actions button:not(.inbox-jump), .secret-toggle")) control.disabled = false;
          }
        }
      } finally {
        deciding.delete(data.id);
        if (returnToPrompt && view === deps.currentView && state.view === "chat" && document.activeElement === document.body &&
            !document.querySelector("dialog[open], :popover-open")) focusComposer({ preventScroll: true });
      }
    }
    const denyLabel = !inInbox && input && data.form !== "secrets" ? "Skip" : input || elicitation ? "Decline" : "Deny";
    const targetHint = !hiddenContent && !data.redacted
      ? (risk?.command || risk?.paths?.slice(0, 2).join(", ")
        || (typeof args.command === "string" ? args.command : undefined)
        || (typeof args.path === "string" ? args.path : typeof args.filePath === "string" ? args.filePath : undefined)
        || data.summary || data.reason)
      : (data.summary || data.reason);
    const descParts = [title, data.tool, targetHint];
    const descriptionText = descParts.filter(Boolean).join(" · ").slice(0, 140);
    const descriptionId = "approval-desc-" + (inInbox ? "inbox-" : "") + data.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const description = el("span", descriptionText, "sr-only");
    description.id = descriptionId;
    panel.append(description);
    const deny = decision(denyLabel, "D", () => decide(false, false));
    deny.dataset.action = "deny";
    deny.setAttribute("aria-keyshortcuts", inInbox ? "d" : "D");
    if (descriptionText) deny.setAttribute("aria-describedby", descriptionId);
    controls.append(deny);
    if (valid && !input && !elicitation && !remember && !gitAction && data.canRemember === true) {
      const allowRun = decision("Allow for this run", "Shift+A", () => decide(true, true));
      allowRun.dataset.action = "allow-run";
      allowRun.title = "Allow the same command, the same file or the same call again during this run. Never saved to disk.";
      if (descriptionText) allowRun.setAttribute("aria-describedby", descriptionId);
      controls.append(allowRun);
    }
    if (valid) {
      // A secrets form (request_secret) keeps the answers in Penguin; other questions go to the agent.
      const accept = decision(remember ? "Always allow" : input ? (data.form === "secrets" ? "Save securely" : "Send answers") : urlMode ? "Confirm" :
        elicitation ? "Submit" : inInbox ? "Allow" : "Allow once", "A", () => decide(true), "primary");
      accept.dataset.action = remember ? "always-allow" : "allow";
      if (descriptionText) accept.setAttribute("aria-describedby", descriptionId);
      controls.append(accept);
    }
    const once = controls.querySelector<HTMLButtonElement>('[data-action="allow"]');
    const always = controls.querySelector<HTMLButtonElement>('[data-action="always-allow"], [data-action="allow-run"]');
    once?.setAttribute("aria-keyshortcuts", inInbox ? "a" : "A");
    always?.setAttribute("aria-keyshortcuts", "Shift+A");
    panel.onkeydown = event => {
      if (event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
          !(inInbox ? controls.parentElement! : controls).contains(event.target as Node)) return;
      const key = event.key.toLowerCase();
      const action = key === "a" ? (event.shiftKey ? always : once) : key === "d" && !event.shiftKey ? deny : null;
      if (action && !action.disabled) {
        event.preventDefault();
        // An explicit move to the matching Allow button distinguishes a deliberate
        // shortcut from a second A delivered to the automatically focused Deny.
        void decide(action !== deny, action === always, document.activeElement === action);
      }
    };
    panel.onsubmit = event => event.preventDefault();
    const links = el("div", undefined, "approval-links");
    const target = { approvalId: data.id, runId: view.id!, sessionId: data.sessionId ?? view.sessionId, projectId: data.projectId ?? view.projectId };
    if (!denyOnly) links.append(button("Change permissions for this chat", event => {
      event.stopPropagation();
      void focusRun(target, true);
    }, "quiet-button"));
    if (deciding.has(data.id)) for (const control of controls.children as HTMLCollectionOf<HTMLButtonElement>) control.disabled = true;
    if (inInbox) {
      const actions = el("div", undefined, "inbox-actions");
      // The jump joins this group later. It is no decision, so it stays outside .row-actions, which adds no box here.
      const decide = el("span", undefined, "shortcut-pair shortcut-pair-decide");
      controls.style.display = "contents";
      decide.append(controls);
      actions.append(decide);
      body.append(failure);
      panel.append(links, actions);
      return panel;
    }
    body.append(failure, controls);
    panel.append(el("small", "From the composer · " + shortcut("cycle") + "   /   " +
      "With a decision button focused · " + ["D · " + denyLabel, once && "A · " + once.textContent,
        always && "Shift+A · " + always.textContent].filter(Boolean).join("   /   "), "muted"));
    body.append(links);
    return panel;
  }

  return {
    setSecretVisibility, clearPollError, pollError, inbox, refreshInbox, removeInboxItem, focusApproval, approve, renderInbox,
    get inboxItems() { return inboxItems; },
    set chatDecisionAfter(value: number) { chatDecisionAfter = value; },
  };
}
