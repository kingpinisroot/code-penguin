import type { SidechatMessage, SidechatModel, SidechatRecord, SidechatSnapshotInfo } from "./sidechat.js";

const errors: Record<string, string> = {
  message_too_large: "Shorten your question before sending.",
  sidechat_busy: "A reply is already running for this chat.",
  sidechat_limit: "Three sidechats are running. Wait for one to finish.",
  conversation_closing: "This conversation is being deleted.",
  conversation_deleted: "This conversation was deleted.",
  provider_unavailable: "Check the selected provider and its credentials.",
  provider_unreachable: "Could not reach the provider. Check your connection.",
  invalid_model: "Choose an available chat model.",
  timeout: "The provider took too long to reply.",
  empty_response: "The provider returned an empty answer.",
  disconnected: "Sidechat disconnected.",
  shutdown: "The desktop server closed.",
  user: "Reply stopped.",
};

function snapshotLabel(info: SidechatSnapshotInfo) {
  const parts = [info.throughEventIndex < 0 ? "Empty snapshot" : "Saved through event " + (info.throughEventIndex + 1)];
  if (info.mainRunActive) parts.push("run in progress");
  if (info.omittedMessages) parts.push(info.omittedMessages + " omitted");
  if (info.truncated) parts.push("shortened");
  return parts.join(" · ");
}

type RequestFailure = Error & { code?: string };

/** A saved message, or the answer that is still arriving. */
type PanelMessage = Partial<SidechatMessage> & Pick<SidechatMessage, "role" | "content"> & { streaming?: boolean };

interface SidechatResponse {
  model?: SidechatModel;
  limits?: { messageChars?: number };
  active?: { runId: string } | null;
  sidechat: (Pick<SidechatRecord, "messages" | "droppedMessages" | "usage"> & { hasMore?: boolean }) | null;
}

interface SidechatResult {
  runId: string;
  persisted: boolean;
  reason?: string;
  answer?: PanelMessage;
  message?: PanelMessage;
}

type SidechatEvent =
  | { type: "sidechat_started"; data: { runId: string; model: SidechatModel; userMessage: SidechatMessage; snapshot?: SidechatSnapshotInfo } }
  | { type: "sidechat_status"; data: { runId: string; phase: string; attempt?: number; maxAttempts?: number } }
  | { type: "sidechat_delta"; data: { runId: string; text: string } }
  | { type: "sidechat_completed" | "sidechat_cancelled" | "sidechat_error"; data: SidechatResult }
  | { type: "sidechat_finished"; data: { runId: string } };

/** Renderer state of one conversation's sidechat. */
interface SidechatSession {
  id: string;
  path: string;
  draft: string;
  messages: PanelMessage[];
  data?: SidechatResponse | null;
  answer?: PanelMessage | null;
  runId?: string | null;
  runningModel?: SidechatModel | null;
  phase?: string;
  error?: string;
  scroll?: number;
  exists?: boolean;
  externalRun?: boolean;
  loading?: boolean;
  sending?: boolean;
  stopping?: boolean;
  clearing?: boolean;
  finished?: boolean;
  persisted?: boolean;
  refresh?: boolean;
}

interface SidechatDeps {
  $: <T extends HTMLElement = HTMLElement>(id: string) => T;
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
  button: (label: string, action: () => void, className?: string) => HTMLButtonElement;
  request: (path: string, method?: string, data?: unknown) => Promise<SidechatResponse>;
  markdown: (source: string) => Node;
  chat: {
    selection: () => Pick<SidechatModel, "provider" | "model"> | undefined;
    stream: (path: string, data: unknown, receive: (event: SidechatEvent) => void) => Promise<unknown>;
    enterToSend: () => boolean | undefined;
  };
  presence: (exists: boolean, busy: boolean) => void;
}

export function mountSidechat({ $, el, button, request, markdown, chat, presence }: SidechatDeps) {
  const input = $<HTMLTextAreaElement>("sidechat-input");
  const history = $("sidechat-history");
  const error = $("sidechat-error");
  const confirm = $("sidechat-confirm");
  // Keep streams alive across tab and chat switches. Only the selected record
  // can paint the panel. Idle history is reloaded from the server on open.
  const sessions = new Map<string, SidechatSession>();
  let current: SidechatSession | undefined, shown: boolean | undefined, poll: ReturnType<typeof setTimeout> | undefined;
  history.addEventListener("scroll", () => {
    if (shown && current && history.clientHeight) {
      current.scroll = history.scrollHeight - history.scrollTop - history.clientHeight < 48 ? undefined : history.scrollTop;
    }
  });
  function selected(record: SidechatSession | undefined) { return shown && current === record; }
  function controls() {
    const record = current;
    const busy = Boolean(record?.sending || record?.runId);
    $("tab-sidechat").classList.toggle("replying", busy);
    presence(Boolean(record?.data ? record.data.sidechat || record.runId : record?.exists), busy || Boolean(record?.externalRun));
    if (!shown) return;
    const selection = chat.selection();
    const model = record?.runningModel ?? record?.data?.model;
    const override = !record?.runningModel && selection &&
      (selection.provider !== model?.provider || selection.model !== model?.model);
    const label = override ? selection.model : model?.displayName || model?.model;
    $("sidechat-model").textContent = label || "Sidechat";
    $("sidechat-model").title = [override ? selection.provider : model?.providerLabel, label].filter(Boolean).join(" / ");
    const locked = !record?.data || record.loading || record.clearing;
    const limit = record?.data?.limits?.messageChars ?? 8000;
    const length = input.value.trim().length;
    input.disabled = (!record?.data || record.clearing) as boolean;
    $("sidechat-send").hidden = busy;
    $<HTMLButtonElement>("sidechat-send").disabled = locked || !label || !length || length > limit || !confirm.hidden;
    $("sidechat-stop").hidden = !busy;
    $<HTMLButtonElement>("sidechat-stop").disabled = (!record?.runId || record.stopping) as boolean;
    $<HTMLButtonElement>("sidechat-clear").disabled = locked || busy || !record.messages.length;
    const status = record?.phase || (!record ? "Open a saved chat to ask a question."
      : length > limit ? "Shorten your question to " + limit + " characters."
      : record.data && !label ? errors.invalid_model : "");
    // Delta events also call controls. Only announce phase transitions.
    if ($("sidechat-status").textContent !== status) $("sidechat-status").textContent = status;
    const ask = $<HTMLButtonElement>("sidechat-send");
    if (ask.disabled) ask.setAttribute("aria-description", status || (!length ? "Enter a question." : "Confirm the current selection."));
    else ask.removeAttribute("aria-description");
    const usage = record?.data?.sidechat?.usage;
    $("sidechat-usage").textContent = length ? length + " / " + limit : usage
      ? [usage.responses + (usage.responses === 1 ? " reply" : " replies"),
        usage.failed && usage.failed + " failed", usage.cancelled && usage.cancelled + " stopped",
        (usage.promptTokens + usage.completionTokens) + " tokens"].filter(Boolean).join(" · ") : "";
  }
  function message(item: PanelMessage) {
    const node = el("article", undefined, "sc-" + item.role);
    if (item.role === "user") {
      node.append(el("p", item.content));
      if (item.snapshot) node.append(el("small", snapshotLabel(item.snapshot)));
    } else {
      node.append(el("strong", item.model?.displayName || "Assistant"));
      if (item.streaming) node.append(el("p", item.content, "sc-stream"));
      else if (item.content) node.append(markdown(item.content));
      if (item.truncated) node.append(el("small", "Answer shortened"));
      if (item.error) node.append(el("small", errors[item.error.code] || item.error.message, "sc-error"));
      if (item.status === "cancelled") node.append(el("small", errors[item.cancelReason!] || "Reply stopped."));
    }
    return node;
  }
  function render(record: SidechatSession | undefined) {
    if (!selected(record)) return;
    history.replaceChildren();
    error.replaceChildren();
    error.hidden = !record?.error;
    if (record?.error) {
      error.append(record.error, button("Reload", () => load(record), "quiet-button"));
    }
    const saved = record?.data?.sidechat;
    if (saved?.droppedMessages) history.append(el("small", saved.droppedMessages + " older messages removed"));
    if (saved?.hasMore) history.append(button("Show older messages", () => load(record, true), "quiet-button"));
    if (record?.data && !record.messages.length && !record.runId) {
      const empty = el("div", undefined, "sc-empty");
      empty.append(el("strong", "A question on the side"), el("p", "Ask what changed or why. Your question stays out of the main conversation."));
      history.append(empty);
    }
    for (const item of record?.messages ?? []) history.append(message(item));
    history.scrollTop = record?.scroll ?? history.scrollHeight;
    controls();
  }
  function failure(record: SidechatSession, cause: unknown) {
    record.error = errors[(cause as RequestFailure).code!] || (cause as RequestFailure).message;
    render(record);
  }
  async function load(record: SidechatSession | undefined, older = false, open = false) {
    if (!record || !selected(record) || record.sending || record.loading || record.clearing) return;
    clearTimeout(poll);
    record.loading = true;
    record.exists = record.externalRun = false;
    record.error = "";
    record.phase = record.runId ? "A reply is in progress…" : "Loading sidechat…";
    controls();
    try {
      const data = await request(record.path + (older ? "?limit=40" : ""), open ? "POST" : "GET");
      record.data = data;
      record.messages = data.sidechat?.messages ?? [];
      record.runId = data.active?.runId;
    } catch (cause) {
      record.error = errors[(cause as RequestFailure).code!] || (cause as RequestFailure).message;
      record.data = null;
      record.messages = [];
      record.runId = null;
    } finally {
      record.loading = false;
      record.phase = record.runId ? "A reply is in progress…" : "";
      render(record);
      if (current === record && !shown) controls();
      if (selected(record) && record.runId) poll = setTimeout(() => load(record), 1500);
    }
  }
  function receive(record: SidechatSession, { type, data }: SidechatEvent) {
    if (type === "sidechat_started") {
      record.runId = data.runId;
      record.runningModel = data.model;
      record.draft = "";
      if (current === record) input.value = "";
      record.phase = "Waiting for reply…";
      record.answer = { role: "assistant", content: "", streaming: true, model: data.model };
      record.messages.push({ ...data.userMessage, snapshot: data.snapshot }, record.answer);
      render(record);
      return;
    }
    if (!record.runId || data.runId !== record.runId) return;
    if (type === "sidechat_status") {
      record.phase = data.phase === "retry" ? "Retrying · attempt " + data.attempt + " of " + data.maxAttempts : "Waiting for reply…";
    } else if (type === "sidechat_delta") {
      record.phase = "Replying…";
      record.answer!.content = data.text;
      if (selected(record)) {
        const follow = history.scrollHeight - history.scrollTop - history.clientHeight < 48;
        history.querySelector(".sc-stream")!.textContent = data.text;
        if (follow) history.scrollTop = history.scrollHeight;
      }
    } else if (["sidechat_completed", "sidechat_cancelled", "sidechat_error"].includes(type)) {
      record.messages[record.messages.length - 1] = ((data as SidechatResult).answer ?? (data as SidechatResult).message)!;
      record.persisted = (data as SidechatResult).persisted;
      if (!(data as SidechatResult).persisted) record.error = errors[(data as SidechatResult).reason!] || "This exchange could not be saved.";
      render(record);
    } else if (type === "sidechat_finished") record.finished = true;
    if (selected(record)) controls();
  }
  async function send(record: SidechatSession) {
    const text = record.draft.trim();
    const selection = chat.selection();
    record.sending = true;
    record.finished = record.persisted = false;
    record.phase = "Sending…";
    record.error = "";
    render(record);
    input.readOnly = true;
    input.focus();
    try {
      await chat.stream(record.path + "/messages", { text, ...selection }, event => receive(record, event));
      if (!record.finished) throw new Error("The sidechat stream ended early. Reload to check the saved reply.");
    } catch (cause) {
      failure(record, cause);
      if ((cause as RequestFailure).code === "sidechat_busy") record.refresh = true;
    } finally {
      record.phase = "";
      record.sending = record.stopping = false;
      record.runId = record.runningModel = record.answer = null;
      if (current === record) {
        input.readOnly = false;
        controls();
      } else if (!record.draft) sessions.delete(record.id);
      render(record);
      if (selected(record) && (record.persisted || record.refresh)) {
        record.refresh = false;
        await load(record);
      }
    }
  }
  input.oninput = () => {
    current!.draft = input.value;
    controls();
  };
  input.onkeydown = event => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) !== Boolean(chat.enterToSend())) {
      event.preventDefault();
      if (!event.repeat) $<HTMLFormElement>("sidechat-form").requestSubmit();
    }
  };
  $("sidechat-form").onsubmit = event => {
    event.preventDefault();
    if (!$<HTMLButtonElement>("sidechat-send").disabled && !$("sidechat-send").hidden) void send(current!);
  };
  $("sidechat-stop").onclick = async () => {
    const record = current!;
    const runId = record.runId;
    record.stopping = true;
    input.focus();
    controls();
    try {
      await request(record.path + "/stop", "POST", { runId });
      if (!record.sending && selected(record)) await load(record);
    } catch (cause) {
      if (record.runId === runId && (cause as RequestFailure).code !== "sidechat_not_running") failure(record, cause);
      if ((cause as RequestFailure).code === "sidechat_not_running" && !record.sending) await load(record);
    } finally {
      record.stopping = false;
      controls();
    }
  };
  $("sidechat-clear").onclick = () => {
    confirm.hidden = false;
    controls();
    $("sidechat-keep").focus();
  };
  $("sidechat-keep").onclick = () => {
    confirm.hidden = true;
    controls();
    $("sidechat-clear").focus();
  };
  $("sidechat-delete").onclick = async () => {
    const record = current!;
    confirm.hidden = true;
    record.clearing = true;
    record.phase = "Clearing history…";
    controls();
    try {
      await request(record.path, "DELETE");
      record.messages = [];
      record.data!.sidechat = null;
      record.error = "";
    } catch (cause) { failure(record, cause); }
    finally {
      record.clearing = false;
      record.phase = "";
      render(record);
      if (current === record && !shown) controls();
    }
  };
  // Checking presence must neither create a sidechat nor mark its composer
  // ready before the explicit open request completes.
  async function checkPresence(record: SidechatSession) {
    try {
      const data = await request(record.path);
      if (record !== current || record.loading || record.data) return;
      record.exists = Boolean(data.sidechat || data.active);
      record.externalRun = Boolean(data.active);
      controls();
    } catch { /* An unavailable sidechat stays out of chat details. */ }
  }
  function open() {
    clearTimeout(poll);
    confirm.hidden = true;
    input.value = current?.draft ?? "";
    input.readOnly = Boolean(current?.sending);
    render(current);
    if (shown) void load(current, false, true);
    else history.replaceChildren();
  }
  return {
    controls,
    visible(value: boolean) {
      shown = value;
      if (shown) open();
      else clearTimeout(poll);
    },
    sync(id: string | undefined) {
      if (id === current?.id) return;
      if (current && !current.sending && !current.draft) sessions.delete(current.id);
      if (id && !sessions.has(id)) sessions.set(id, { id, path: "/api/sessions/" + encodeURIComponent(id) + "/sidechat", draft: "", messages: [] });
      current = sessions.get(id!);
      if (current && !shown && !current.data) void checkPresence(current);
      open();
      controls();
    },
  };
}
