import { shortcut } from "./commands.js";
import type { ApiRequest } from "./api-client.js";
import type { ApprovalRisk } from "./approval-cache.js";
import type { ButtonFn, DomQuery, ElFn, IconFn, NoticeFn, RequestFailure } from "./renderer-types.js";
import type { CockpitView } from "./run-cockpit-ui.js";
import type { PendingApproval, RunSummary } from "./run-registry.js";

interface Question {
  id: string;
  question?: string;
  header?: string;
  isSecret?: boolean;
  isOther?: boolean;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[] | null;
}
/** Reads the current answer. Called only at submission. */
type ReadField = () => unknown;

interface SchemaOption { value: unknown; name: string }
/** The part of an MCP elicitation schema the form supports. */
interface SchemaField {
  type?: string;
  title?: string;
  description?: string;
  format?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: { const: unknown; title?: string }[];
  anyOf?: { const: unknown; title?: string }[];
  items?: SchemaField;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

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
  state: { view: string };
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
}

export function mountApprovals(deps: ApprovalsDeps) {
  const {
    $, el, button, icon, state, request, notice, pretty, codeLines, formatModelName, runs,
    updateRunCount, updateTimers, restoredStatus, renderSessions, runTitle, focusRun, closeSidebar, focusComposer,
  } = deps;

  function setSecretVisibility(field: Element, visible: boolean) {
    const input = field.querySelector("input")!;
    const toggle = field.querySelector("button")!;
    input.type = visible ? "text" : "password";
    toggle.setAttribute("aria-label", visible ? "Hide value" : "Show value");
    toggle.replaceChildren(icon(visible ? "eye-off" : "eye"));
  }

  // Read values only at submission. Secret answers never enter the draft or transcript.
  function questionField(panel: HTMLElement, question: Question): ReadField {
    const label = el("label", question.question || question.header || question.id);
    const input = el("input");
    input.type = question.isSecret ? "password" : "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.required = true;
    const options = question.options ?? [];
    if (options.length && !question.isSecret) {
      const group = el("fieldset", undefined, "question-options");
      group.append(el("legend", label.textContent!));
      const name = crypto.randomUUID();
      const choices = options.map(option => {
        const row = el("label");
        const choice = el("input");
        choice.type = question.multiSelect ? "checkbox" : "radio";
        choice.name = name;
        choice.value = option.label;
        const copy = el("span", option.label);
        if (option.description) copy.append(el("small", option.description, "muted"));
        row.append(choice, copy);
        group.append(row);
        return choice;
      });
      const other = question.isOther || question.multiSelect !== undefined;
      input.placeholder = "Other";
      input.ariaLabel = "Other";
      if (other) group.append(input);
      const answers = () => [...choices.filter(item => item.checked).map(item => item.value),
        ...(input.value.trim() ? [input.value.trim()] : [])];
      function validate() {
        input.required = false;
        choices[0].setCustomValidity(answers().length ? "" : "Choose an answer.");
      }
      for (const choice of choices) choice.onchange = () => {
        if (!question.multiSelect) input.value = "";
        validate();
      };
      input.oninput = () => {
        if (!question.multiSelect && input.value.trim()) for (const choice of choices) choice.checked = false;
        validate();
      };
      validate();
      panel.append(group);
      return answers;
    }
    if (question.isSecret) {
      const field = el("div", undefined, "secret-field");
      input.id = "secret-" + crypto.randomUUID();
      label.htmlFor = input.id;
      const toggle = button("", () => {
        const { selectionStart, selectionEnd, selectionDirection } = input;
        setSecretVisibility(field, input.type === "password");
        input.focus({ preventScroll: true });
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection!);
      }, "secret-toggle");
      // A form can ask for several secrets, so each eye names its own.
      label.id = input.id + "-label";
      toggle.setAttribute("aria-describedby", label.id);
      field.append(input, toggle);
      setSecretVisibility(field, false);
      panel.append(label, field);
    } else {
      label.append(input);
      panel.append(label);
    }
    return () => [input.value];
  }

  function schemaField(panel: HTMLElement, key: string, field: SchemaField, required: boolean): ReadField {
    const label = el("label", (field.title || key) + (required ? " *" : ""));
    if (field.description) label.append(el("small", field.description));
    const multiple = field.type === "array";
    const schema = multiple ? field.items : field;
    const options: SchemaOption[] | null = schema?.enum?.map((value, i) => ({ value, name: schema!.enumNames?.[i] ?? String(value) }))
      ?? (schema?.oneOf ?? schema?.anyOf)?.map((item) => ({ value: item.const, name: item.title ?? String(item.const) }))
      ?? (field.type === "boolean" ? [{ value: true, name: "Yes" }, { value: false, name: "No" }] : null);
    const control = el(options ? "select" : "input");
    control.required = required;
    label.append(control);
    panel.append(label);
    if (options) {
      (control as HTMLSelectElement).multiple = multiple;
      if (!multiple) (control as HTMLSelectElement).add(new Option("Choose a value", ""));
      for (const [index, option] of options.entries()) {
        const selected = multiple ? Array.isArray(field.default) && field.default.includes(option.value) : field.default === option.value;
        (control as HTMLSelectElement).add(new Option(option.name, String(index), false, Boolean(selected)));
      }
      const values = () => Array.from((control as HTMLSelectElement).selectedOptions, ({ value }) => value === "" ? undefined : options[Number(value)]?.value);
      if (multiple) control.onchange = () => {
        const count = values().length;
        control.setCustomValidity((count && count < field.minItems!) || count > field.maxItems! ? "Check the number of choices." : "");
      };
      if (multiple) (control.onchange as () => void)();
      return () => {
        const selected = values();
        return multiple ? selected.length ? selected : undefined : selected[0];
      };
    }
    if (field.type === "number" || field.type === "integer") {
      (control as HTMLInputElement).type = "number";
      (control as HTMLInputElement).step = field.type === "integer" ? "1" : "any";
      if (field.minimum !== undefined) (control as HTMLInputElement).min = String(field.minimum);
      if (field.maximum !== undefined) (control as HTMLInputElement).max = String(field.maximum);
    } else if (field.type === "string") {
      (control as HTMLInputElement).type = field.format === "email" ? "email" : field.format === "uri" ? "url" : field.format === "date" ? "date" : "text";
      if (Number.isInteger(field.minLength) && field.minLength! >= 0) (control as HTMLInputElement).minLength = field.minLength!;
      if (Number.isInteger(field.maxLength) && field.maxLength! >= 0) (control as HTMLInputElement).maxLength = field.maxLength!;
    } else throw new Error("Unsupported field: " + key);
    control.value = (field.default ?? "") as string;
    return () => control.value === "" ? undefined : control.type === "number" ? (control as HTMLInputElement).valueAsNumber : control.value;
  }

  let inboxItems: ApprovalRequest[] = [];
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

  function renderInbox(advance = false) {
    const count = inboxItems.length;
    updateRunCount("approval-count", count);
    $("approval-inbox-open").hidden = !count;
    $("approval-inbox-open").setAttribute("aria-label", "Approval inbox · " + count + " pending");
    const list = $("approval-list");
    const focused = document.activeElement!;
    let panelsChanged = advance;
    for (const panel of list.querySelectorAll<HTMLElement>(".approval")) {
      if (!inboxItems.some(item => item.id === panel.dataset.requestId)) {
        panel.remove();
        panelsChanged = true;
      }
    }
    // Retain pending forms across Escape and reopen, including unsent answers.
    if (!inbox.open) return;
    if (!count) {
      if (!list.childElementCount) list.append(el("p", "No pending approvals.", "muted"));
      if (advance || !focused.isConnected || focused === document.body) $("approval-inbox-close").focus();
      return;
    }
    list.querySelector(":scope > p")?.remove();
    for (const data of inboxItems) {
      const panel = list.querySelector<HTMLElement>('[data-request-id="' + CSS.escape(data.id) + '"]');
      if (panel) updateApprovalMeta(panel, data);
      else {
        list.append(approve(data, runs.get(data.runId!) ?? { id: data.runId! }, removeInboxItem, true));
        panelsChanged = true;
      }
    }
    // The dialog can recenter every card under the pointer when the list changes.
    if (panelsChanged) inboxAllowAfter = performance.now() + 500;
    updateTimers();
    if (advance) {
      const panel = list.querySelector(".approval")!;
      const control = panel.querySelector<HTMLElement>('[data-action="deny"]:enabled') ?? panel.querySelector<HTMLElement>(".approval-links button");
      control!.focus();
      panel.scrollIntoView({ block: "nearest" });
    } else if (!focused.isConnected) $("approval-inbox-close").focus();
  }

  function removeInboxItem(id: string) {
    inboxGeneration++;
    inboxItems = inboxItems.filter(item => item.id !== id);
    const focused = document.activeElement!;
    renderInbox(deciding.has(id) && (focused === document.body || focused.closest<HTMLElement>(".approval")?.dataset.requestId === id));
  }

  function syncRestoredApprovals(view: CockpitView, items: ApprovalRequest[]) {
    const countChanged = view.pendingApprovals !== items.length;
    for (const [id, entry] of view.approvals) {
      if (!items.some(item => item.id === id)) {
        entry.panel.remove();
        view.approvals.delete(id);
      }
    }
    for (const data of items) {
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
      const { approvals, now } = await request<{ approvals: ApprovalRequest[]; now?: number }>("/api/approvals", "GET", undefined, false, AbortSignal.timeout(8000));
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
    return [runs.get(view.id!)?.approvals.get(id)?.panel,
      $("approval-list").querySelector<HTMLFormElement>('[data-request-id="' + CSS.escape(id) + '"]')].filter(Boolean) as HTMLFormElement[];
  }

  /**
   * Moves the focus to a waiting request of the open chat: the one with this ID, otherwise the oldest.
   * It always lands on Deny. Every card has that button and it comes first, so Enter never allows
   * anything here. Allow also stays off for a moment, for keys that were meant for the composer.
   */
  function focusApproval(id?: string): boolean {
    const waiting = runs.get(deps.currentView?.id ?? "")?.approvals ?? new Map<string, { panel: HTMLElement }>();
    const deny = [...waiting].filter(([key]) => id === undefined || key === id)
      .map(([, { panel }]) => panel.querySelector<HTMLElement>('[data-action="deny"]:enabled')).find(Boolean);
    if (!deny) return false;
    chatAllowAfter = performance.now() + 500;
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
    const meta = el("div", undefined, "approval-meta");
    meta.append(el("span", undefined, "approval-batch"));
    if (Number.isFinite(data.expiresAt)) {
      const countdown = el("span", undefined, "approval-countdown");
      countdown.dataset.expiresAt = String(data.expiresAt);
      countdown.dataset.duration = String(Math.max(1000, data.expiresAt! - (Number.isFinite(data.createdAt) ? data.createdAt! : Date.now() + deps.clockOffset)));
      meta.append(countdown);
    }
    if (inInbox) panel.append(el("strong", runTitle(deps.runSummaries.find(run => run.id === view.id) ?? data)));
    panel.append(meta);
    updateApprovalMeta(panel, data);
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
    panel.append(el("h3", gitTitle || (input ? data.tool : elicitation ? "Request from " + (args.serverName || data.tool) : `Allow ${data.tool}?`)));
    if (data.reason) panel.append(el("p", data.reason));
    const risk = data.risk;
    // Only the live chat can show the original arguments. Replayed cards are redacted too.
    const hiddenContent = risk?.signals?.includes("hidden-content");
    const denyOnly = hiddenContent && (inInbox || data.redacted || data.truncated);
    if (risk) {
      const badge = el("strong", formatModelName(risk.level) + " risk · " + risk.summary, "approval-risk");
      badge.dataset.level = risk.level;
      panel.append(badge);
      if (risk.command) panel.append(el("pre", [risk.cwd, "$ " + risk.command].filter(Boolean).join("\n"), "approval-command"));
      if (risk.paths?.length) panel.append(el("p", risk.paths.join(", ") + (risk.pathsTruncated ? " …" : "")));
      if (risk.diffStat) {
        const { files, additions, deletions } = risk.diffStat;
        panel.append(el("p", files + " files · +" + additions + (deletions == null ? "" : " / −" + deletions)));
      }
    } else if (data.summary) panel.append(el("p", data.summary));
    if (data.truncated || risk?.pathsTruncated) {
      panel.append(el("small", (data.redacted ? "Redacted · " : "") + "Some details were truncated.", "muted"));
    } else if (data.redacted) panel.append(el("small", "Sensitive values are redacted.", "muted"));
    let valid = !denyOnly;
    try {
      if (input) {
        if (!Array.isArray(args.questions) || !args.questions.length) throw new Error("Missing questions.");
        for (const q of args.questions) fields.set(q.id, questionField(panel, q));
      } else if (gitAction && !hiddenContent) {
        const hooks = hooksNote(args);
        if (data.tool === "git_commit" && args.stat && Array.isArray(args.files)) {
          const { files, additions, deletions } = args.stat;
          if (args.branch) panel.append(el("strong", "Branch · " + args.branch));
          panel.append(el("pre", args.message, "approval-command"),
            el("strong", files + (files === 1 ? " file" : " files") + " · +" + additions + " / −" + deletions),
            el("pre", args.files.map(file => file.status + "  " + file.path).join("\n")));
          if (files > args.files.length) panel.append(el("small", "Showing the first " + args.files.length + " files.", "muted"));
          if (hooks) panel.append(el("p", ...hooks));
        } else {
          if (data.tool !== "git_commit") {
            panel.append(el("p", "This shares work outside your computer. Check the destination before allowing it.", "approval-warning"));
            const push = data.tool === "git_push";
            const destination = [args.remote, push ? args.remoteBranch : args.base].filter(Boolean).join("/");
            panel.append(el("strong", [args.head ?? args.branch, destination].filter(Boolean).join(" → ")));
            const description = push ? [args.url, Number.isInteger(args.ahead) && args.ahead + (args.ahead === 1 ? " commit ahead" : " commits ahead"),
              (args.setsUpstream || args.setUpstream) && "Set upstream"] : [args.title, args.body, args.compareUrl];
            panel.append(el("pre", description.filter(Boolean).join("\n"), "approval-command"));
            if (hooks) panel.append(el("p", ...hooks));
          }
          const details = el("details", undefined, "approval-raw");
          details.open = data.tool === "git_commit";
          details.append(el("summary", "Show arguments"), el("pre", pretty(args)));
          panel.append(details);
        }
      } else if (urlMode) {
        const url = new URL(args.url!);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("Unsafe request URL.");
        panel.append(el("p", "Check the destination before opening it in your browser."), el("code", url.href),
          button("Copy URL", () => navigator.clipboard.writeText(url.href).catch(() => notice("Could not copy the URL."))));
      } else if (elicitation) {
        const schema = args.requestedSchema;
        if (schema?.type !== "object" || !schema.properties) throw new Error("Unsupported request form.");
        for (const [key, field] of Object.entries(schema.properties)) {
          fields.set(key, schemaField(panel, key, field, schema.required?.includes(key) ?? false));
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
            panel.append(preview);
            for (const key of typeof args.patch === "string" ? ["patch"] : ["oldString", "newString"]) shown.add(key);
          }
          if (!risk?.command && typeof args.command === "string") {
            panel.append(el("pre", args.command, "approval-command"));
            shown.add("command");
          }
        }
        const raw = el("pre", pretty(args), "approval-arguments");
        const keys = Object.keys(args);
        if (keys.length && !hiddenContent && keys.every(key => shown.has(key))) {
          const details = el("details", undefined, "approval-raw");
          details.append(el("summary", "Show arguments"), raw);
          panel.append(details);
        } else panel.append(raw);
      }
    } catch (error) {
      valid = false;
      panel.append(el("p", (error as Error).message));
    }
    const controls = el("div", undefined, "row-actions");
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
        if (deny) deny.textContent = instruction.value.trim() ? "Deny with instruction" : "Deny";
      };
      panel.append(instruction);
      if (data.requester) {
        panel.append(el("small", `The ${data.requester} requested approval. Your instruction goes only to the lead agent.`, "muted"));
      }
    }
    if (hiddenContent) {
      const warning = el("p", inInbox ? "Part of this command is hidden - review it in the chat."
        : denyOnly ? "Part of this command is hidden. You can only deny this request."
          : "The command preview is incomplete. Review the full arguments above before allowing it.", "approval-warning");
      warning.setAttribute("role", "alert");
      panel.append(warning);
    }
    const failure = el("p", undefined, "approval-error");
    failure.setAttribute("role", "alert");
    async function decide(allow: boolean, rememberChoice = remember, focusedShortcut = false) {
      if (!inInbox && performance.now() < chatDecisionAfter) return;
      if (allow && !focusedShortcut && performance.now() < (inInbox ? inboxAllowAfter : chatAllowAfter)) return;
      if (deciding.has(data.id) || panel.hidden || allow && (!valid || !panel.reportValidity())) return;
      const payload: ApprovalDecision = { id: data.id, runId: view.id!, allow, remember: allow && Boolean(rememberChoice) };
      if (allow && (input || elicitation && !urlMode)) {
        payload[input ? "answers" : "content"] = Object.fromEntries(Array.from(fields, ([key, read]): [string, unknown] => [key, read()]));
      }
      const returnToPrompt = !inInbox && controls.contains(document.activeElement);
      deciding.add(data.id);
      for (const copy of approvalPanels(view, data.id)) {
        for (const field of copy.querySelectorAll(".secret-field")) setSecretVisibility(field, false);
        for (const control of copy.querySelectorAll<HTMLButtonElement>(".row-actions button, .secret-toggle")) control.disabled = true;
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
          copy.hidden = true;
        }
        void refreshInbox();
      } catch (error) {
        if ((error as RequestFailure).code === "approval_expired") {
          expired(data.id);
          if (inbox.open) $("approval-feedback").textContent = (error as Error).message;
          else notice((error as Error).message, "warning");
          void refreshInbox();
        } else {
          for (const copy of approvalPanels(view, data.id)) {
            copy.querySelector(".approval-error")!.textContent = (error as Error).message;
            if (copy.querySelector(".approval-countdown")?.textContent === "Expired") continue;
            for (const control of copy.querySelectorAll<HTMLButtonElement>(".row-actions button, .secret-toggle")) control.disabled = false;
          }
        }
      } finally {
        deciding.delete(data.id);
        if (returnToPrompt && view === deps.currentView && state.view === "chat" && document.activeElement === document.body &&
            !document.querySelector("dialog[open], :popover-open")) focusComposer({ preventScroll: true });
      }
    }
    const deny = button(input && data.form !== "secrets" ? "Skip" : input || elicitation ? "Decline" : "Deny", () => decide(false, false));
    deny.dataset.action = "deny";
    deny.setAttribute("aria-keyshortcuts", "D");
    controls.append(deny);
    if (valid && !input && !elicitation && !remember && !gitAction && data.canRemember === true) {
      const allowRun = button("Allow for this run", () => decide(true, true));
      allowRun.dataset.action = "allow-run";
      allowRun.title = "Allow the same command, the same file or the same call again during this run. Never saved to disk.";
      controls.append(allowRun);
    }
    if (valid) {
      // A secrets form (request_secret) keeps the answers in Penguin; other questions go to the agent.
      const accept = button(remember ? "Always allow" : input ? (data.form === "secrets" ? "Save securely" : "Send answers") : urlMode ? "Confirm" :
        elicitation ? "Submit" : "Allow once", () => decide(true), "primary");
      accept.dataset.action = remember ? "always-allow" : "allow";
      controls.append(accept);
    }
    const once = controls.querySelector<HTMLButtonElement>('[data-action="allow"]');
    const always = controls.querySelector<HTMLButtonElement>('[data-action="always-allow"], [data-action="allow-run"]');
    once?.setAttribute("aria-keyshortcuts", "A");
    always?.setAttribute("aria-keyshortcuts", "Shift+A");
    panel.onkeydown = event => {
      if (event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
          !controls.contains(event.target as Node)) return;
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
    if (inInbox) links.append(button("Open chat", () => focusRun(target), "quiet-button"));
    if (!denyOnly) links.append(button("Change permissions for this chat", event => {
      event.stopPropagation();
      void focusRun(target, true);
    }, "quiet-button"));
    if (deciding.has(data.id)) for (const control of controls.children as HTMLCollectionOf<HTMLButtonElement>) control.disabled = true;
    panel.append(failure, controls, el("small", (inInbox ? "" : "From the composer · " + shortcut("cycle") + "   /   ") +
      "With a decision button focused · " + ["D · " + deny.textContent, once && "A · " + once.textContent,
        always && "Shift+A · " + always.textContent].filter(Boolean).join("   /   "), "muted"), links);
    return panel;
  }

  return {
    setSecretVisibility, clearPollError, pollError, inbox, refreshInbox, removeInboxItem, focusApproval, approve,
    get inboxItems() { return inboxItems; },
    set chatDecisionAfter(value: number) { chatDecisionAfter = value; },
  };
}
