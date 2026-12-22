// Voice input: the composer's microphone and the Voice settings page. The
// transcript only ever goes into the draft; nothing here can send a message.
import { releasesKey } from "./commands.js";
import { MAX_SECONDS, startCapture, type Capture } from "./dictation-capture.js";
import type { DictationStatus, Transcription } from "../dictation/service.js";
import type { ApiError, ButtonFn, DomQuery, ElFn, HttpMethod, IconFn, ModelSelection, Notice, RequestFn } from "./renderer-types.js";

const MIN_SAMPLES = 16_000 * .3;
/** Holding the button or the shortcut longer than this is push-to-talk. */
const HOLD_MS = 500;
const megabytes = (bytes: number) => Math.round(bytes / 1_000_000) + " MB";
const clock = (seconds: number) => Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
const places = { gpu: "on the graphics card", cpu: "on the processor" };

type DictationState = "idle" | "setup" | "starting" | "recording" | "transcribing" | "error";
type SpeechModelStatus = DictationStatus["models"][number];
type Timer = ReturnType<typeof setTimeout> | number;

/** A failed step. `text` is a transcript that could not be inserted. */
interface DictationProblem extends ApiError { text?: string }

export interface DictationDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  request: RequestFn;
  token(): string;
  notice: Notice;
  /** Reads the current key binding whenever it becomes part of a text. */
  shortcut: { toString(): string };
  settings: { autosave(id: string, save: (explicit: boolean) => Promise<unknown>, options?: { enabled?: () => boolean }): unknown };
  openSettings(): void;
  inChat(): boolean;
  /** Key of the open draft: a chat ID, or `draft:<projectId>`. */
  draftKey(): string;
  projectId(): string | undefined;
  projectName(): string;
  insert(text: string, key: string): void;
  /** The chat's model, or `null` when it cannot clean up a transcript. */
  textModel(): ModelSelection | null;
  focusComposer(): void;
}

/** Named controls of the `voice-settings` form. */
interface VoiceFields {
  language: HTMLSelectElement;
  device: HTMLSelectElement;
  unloadAfter: HTMLSelectElement;
  trimSilence: HTMLInputElement;
  removeFillers: HTMLInputElement;
  cleanup: HTMLInputElement;
  dictionary: HTMLTextAreaElement;
  projectDictionary: HTMLTextAreaElement;
}

export function mountDictation({ $, el, button, icon, request, token, notice, shortcut, settings, openSettings,
  inChat, draftKey, projectId, projectName, insert, textModel, focusComposer }: DictationDeps) {
  const mic = $<HTMLButtonElement>("dictation");
  const strip = $("dictation-strip");
  let status: DictationStatus | null = null;
  let state: DictationState = "idle";
  let capture: Capture | null = null;
  let audio: Int16Array<ArrayBuffer> | null = null;
  let target: { key: string; projectId: string | undefined } | null = null;
  let error: DictationProblem | null = null;
  let held = 0;
  let work: { abort(): void } | null = null;
  let poll: Timer = 0;
  let tick: Timer = 0;
  let picked = "";
  let wasDownloading = false;

  const call = async (path: string, method?: HttpMethod, body?: object) => {
    status = await request<DictationStatus>("/api/dictation" + path, method, body);
    return status;
  };

  async function refresh() {
    clearTimeout(poll);
    try { await call(""); } catch { /* The next request reports it. */ }
    if (wasDownloading && status?.state !== "downloading") {
      wasDownloading = false;
      if (status?.state === "ready") {
        notice("Voice input is ready. Press " + shortcut + " or the microphone to dictate.", "success");
      } else if (status?.downloadError && state !== "setup" && $("voice-models").closest("[hidden]")) notice(status.downloadError.message);
    }
    if (state === "setup" && status?.state === "ready") state = "idle";
    if (status?.state === "downloading") { wasDownloading = true; poll = setTimeout(refresh, 500); }
    render();
    renderSettings();
  }

  // ---- Composer ------------------------------------------------------------
  function setState(next: DictationState) {
    state = next;
    render();
  }

  function row(...children: Node[]) {
    const node = el("div", undefined, "dictation-row");
    node.append(...children);
    return node;
  }

  function progress(label: string, value?: number) {
    const bar = el("progress");
    bar.max = 1;
    if (value !== undefined) bar.value = value;
    bar.setAttribute("aria-label", label);
    return bar;
  }

  function licence(model: SpeechModelStatus) {
    const line = el("small", model.credit + " ", "muted");
    const link = el("a", model.licence.name);
    link.href = model.licence.url;
    const source = el("a", "Source");
    source.href = model.source;
    for (const item of [link, source]) { item.target = "_blank"; item.rel = "noreferrer"; }
    line.append("Licence: ", link, " · ", source);
    return line;
  }

  function downloadRow() {
    const { received, total, model } = status!.download!;
    const name = status!.models.find(item => item.id === model)?.name ?? "speech model";
    return row(el("span", "Downloading " + name + " · " + megabytes(received) + " of " + megabytes(total), "dictation-text"),
      progress("Download progress", received / total),
      button("Cancel", () => void act("/cancel-download"), "quiet-button"));
  }

  const downloadLabel = (model: SpeechModelStatus) => (model.partial ? "Continue download (" + Math.floor(model.partial / model.size * 100) + "%)"
    : "Download " + megabytes(model.size));

  async function act(path: string, body?: object) {
    try {
      await call(path, "POST", body);
      // A short download can be over before the next status arrives.
      if (path === "/download") wasDownloading = true;
      if (path === "/cancel-download") wasDownloading = false;
    }
    catch (failure) { notice((failure as Error).message); }
    await refresh();
  }

  function setupContent(): Node[] {
    if (!status!.supported) return [row(el("span", "Voice input is not available on this system yet.", "dictation-text"), closeButton())];
    if (status!.state === "downloading") {
      const line = downloadRow();
      line.append(button("Hide", () => { setState("idle"); focusComposer(); }, "quiet-button"));
      return [line];
    }
    const model = status!.models.find(item => item.id === (picked || status!.settings.model)) ?? status!.models[0];
    const choice = el("select");
    choice.id = "dictation-model";
    choice.setAttribute("aria-label", "Speech model");
    for (const item of status!.models) {
      const option = el("option", item.name + " · " + megabytes(item.size) + (item.installed ? " · downloaded" : ""));
      option.value = item.id;
      choice.append(option);
    }
    choice.value = model.id;
    choice.onchange = () => { picked = choice.value; render(); $("dictation-model").focus(); };
    const start = button(model.installed ? "Use this model" : downloadLabel(model), () => {
      picked = "";
      if (model.installed) void request("/api/dictation/settings", "PATCH", { model: model.id }).then(refresh, failure => notice(failure.message));
      else void act("/download", { model: model.id });
    }, "primary");
    start.id = "dictation-download";
    const content: Node[] = [el("strong", "Set up voice input"),
      el("p", "Speech is turned into text on this computer. Recordings never leave it and are not saved. The model is downloaded once, then works offline."),
      row(choice, start, closeButton("Not now")), el("small", model.summary, "muted"), licence(model)];
    if (status!.downloadError) {
      const problem = el("p", status!.downloadError.message, "dictation-problem");
      problem.setAttribute("role", "alert");
      content.splice(2, 0, problem);
    }
    return content;
  }

  const closeButton = (label = "Close") => button(label, () => { audio = null; setState("idle"); focusComposer(); }, "quiet-button");

  function render() {
    const downloading = status?.state === "downloading";
    mic.dataset.state = state === "idle" && downloading ? "downloading" : state;
    mic.setAttribute("aria-pressed", String(state === "recording"));
    const label = state === "recording" ? "Stop and insert the text" : state === "transcribing" ? "Transcribing…"
      : downloading ? "Speech model is downloading" : "Dictate; hold to talk";
    mic.ariaLabel = label;
    mic.title = label + " (" + shortcut + ")";
    mic.disabled = state === "transcribing" || state === "starting";
    // The level meter and clock update in place, so the buttons keep focus.
    if (strip.dataset.state === state && ["recording", "transcribing"].includes(state)) return;
    const focused = strip.contains(document.activeElement) ? document.activeElement!.id : "";
    strip.dataset.state = state;
    strip.hidden = state === "idle" || state === "starting";
    let content: Node[] = [];
    if (state === "setup") content = setupContent();
    if (state === "recording") {
      const time = el("span", "0:00", "dictation-time");
      const meter = el("meter");
      meter.max = 1;
      meter.setAttribute("aria-label", "Microphone level");
      const dot = el("span", undefined, "dictation-dot");
      dot.setAttribute("aria-hidden", "true");
      const stop = button("Insert text", () => void finish(), "primary");
      stop.title = "Stop and insert the text (" + shortcut + ")";
      const discard = button("Discard", cancel, "quiet-button");
      discard.title = "Discard the recording (Esc)";
      content = [row(dot, el("span", "Listening", "dictation-text"), time, meter, discard, stop)];
    }
    if (state === "transcribing") {
      content = [row(progress("Transcribing"), el("span", "Transcribing…", "dictation-text"), button("Cancel", cancel, "quiet-button"))];
    }
    if (state === "error") {
      const line = row(icon("warning"), el("span", error!.message, "dictation-text"));
      line.setAttribute("role", "alert");
      if (audio) line.append(button("Try again", () => void transcribe(), "quiet-button"));
      if (error!.text) line.append(button("Copy text", () => void navigator.clipboard.writeText(error!.text!)
        .then(() => notice("Transcript copied.", "success"), () => notice("Could not copy the transcript.")), "quiet-button"));
      line.append(button("Voice settings", openSettings, "quiet-button"), closeButton());
      content = [line];
    }
    strip.replaceChildren(...content);
    if (focused) $<HTMLElement | null>(focused)?.focus({ preventScroll: true });
  }

  function fail(problem: DictationProblem) {
    error = problem;
    setState("error");
  }

  async function start() {
    if (!["idle", "error", "setup"].includes(state)) return;
    if (!status || status.state !== "ready") {
      await refresh();
      if (!status) return fail(new Error("Voice input could not be started. Restart Code Penguin."));
      if (status.state !== "ready") return setState("setup");
    }
    audio = null;
    target = { key: draftKey(), projectId: projectId() };
    let cancelled = false;
    work = { abort: () => { cancelled = true; } };
    setState("starting");
    try {
      const started = await startCapture({ onLevel: level, onEnd: reason => {
        if (reason === "limit") notice("The 5 minute limit was reached.", "info");
        else notice("The microphone was disconnected.", "warning");
        void finish();
      } });
      if (cancelled) { started.cancel(); return; }
      capture = started;
    } catch (failure) {
      if (!cancelled) fail(failure as DictationProblem);
      return;
    }
    work = null;
    setState("recording");
    $("action-announcement").textContent = "Recording";
    // Load the model while the user speaks. Transcribing reports any problem.
    void request("/api/dictation/prepare", "POST", {}).catch(() => {});
    tick = setInterval(() => {
      strip.querySelector(".dictation-time")!.textContent = clock(capture!.seconds) + " / " + clock(MAX_SECONDS);
      // The microphone never stays on where the user cannot see it.
      if (!inChat() || draftKey() !== target!.key) void finish();
    }, 250);
    if (!strip.contains(document.activeElement)) focusComposer();
  }

  function level(peak: number) {
    const meter = strip.querySelector("meter");
    // A square root spreads normal speech over the whole meter.
    if (meter) meter.value = Math.min(1, Math.sqrt(peak));
  }

  async function finish() {
    if (state !== "recording") return;
    clearInterval(tick);
    setState("transcribing");
    const recording = capture;
    capture = null;
    audio = await recording!.stop();
    // Discarding changes the state while the recording stops.
    if ((state as DictationState) !== "transcribing") return;
    if (audio.length < MIN_SAMPLES) { audio = null; return setState("idle"); }
    await transcribe();
  }

  async function transcribe() {
    const controller = new AbortController();
    work = controller;
    setState("transcribing");
    const label = strip.querySelector(".dictation-text")!;
    const bar = strip.querySelector("progress")!;
    const watch = setInterval(() => void request<DictationStatus>("/api/dictation").then(next => {
      if (controller.signal.aborted || work !== controller) return;
      const { transcribing: at, engine } = next;
      if (engine.state === "loading") label.textContent = "Loading the speech model…";
      else if (at?.total! > 1) { label.textContent = "Transcribing part " + (at!.done + 1) + " of " + at!.total; bar.value = at!.done / at!.total; }
      else label.textContent = "Transcribing…";
    }, () => {}), 700);
    try {
      let { text } = await send(audio!, target!.projectId, controller.signal);
      clearInterval(watch);
      if (!text) throw Object.assign(new Error("No speech was recognized. Check your microphone and speak a little louder."), { code: "no_speech" });
      if (status!.settings.cleanup && textModel()) text = await cleanUp(text, controller, label);
      audio = null;
      setState("idle");
      place(text);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if ((failure as DictationProblem).code === "no_speech") audio = null;
      if ((failure as DictationProblem).code === "model_missing") { audio = null; await refresh(); return setState("setup"); }
      fail(failure as DictationProblem);
    } finally {
      clearInterval(watch);
      if (work === controller) work = null;
    }
  }

  async function send(pcm: Int16Array<ArrayBuffer>, project: string | undefined, signal?: AbortSignal): Promise<Transcription> {
    const response = await fetch("/api/dictation/transcribe" + (project ? "?projectId=" + encodeURIComponent(project) : ""), {
      method: "POST", signal, body: pcm, headers: { "X-Penguin-Token": token(), "Content-Type": "application/octet-stream" },
    });
    const result: Transcription & { error?: string; code?: string } = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error ?? "The recording could not be transcribed."), { code: result.code });
    return result;
  }

  // Optional, and text only: the recording itself never goes to a text model.
  async function cleanUp(text: string, controller: AbortController, label: Element) {
    const skip = new AbortController();
    label.textContent = "Cleaning up the text…";
    const raw = button("Insert as spoken", () => skip.abort(), "quiet-button");
    strip.firstElementChild!.append(raw);
    try {
      const result = await request<{ text: string }>("/api/dictation/cleanup", "POST", { text, projectId: target!.projectId, ...textModel() }, false,
        AbortSignal.any([controller.signal, skip.signal]));
      return result.text;
    } catch (failure) {
      if (controller.signal.aborted) throw failure;
      if (!skip.signal.aborted) notice("The text model could not clean up the transcript, so it was inserted as spoken.", "warning");
      return text;
    }
  }

  function place(text: string) {
    try {
      insert(text, target!.key);
      $("action-announcement").textContent = "Dictated text inserted";
    } catch (failure) { fail(Object.assign(failure as Error, { text })); }
  }

  /** Stop whatever is running. The draft stays as it is. */
  function cancel() {
    clearInterval(tick);
    work?.abort();
    work = null;
    capture?.cancel();
    capture = null;
    audio = null;
    setState("idle");
    $("action-announcement").textContent = "Recording discarded";
    focusComposer();
  }

  function toggle() {
    if (state === "recording") void finish();
    else if (state === "setup") closeSetup();
    else void start();
  }
  function closeSetup() { setState("idle"); }

  // A short press toggles. A long one is push-to-talk: letting go finishes.
  let pressed = false;
  function press() {
    pressed = state !== "recording" && state !== "setup";
    held = performance.now();
    toggle();
  }
  function release() {
    if (!pressed) return;
    pressed = false;
    if (performance.now() - held < HOLD_MS) return;
    if (state === "recording") void finish();
    else if (state === "starting") cancel();
  }
  mic.addEventListener("pointerdown", event => {
    if (event.button !== 0 || mic.disabled) return;
    // Keep the caret in the draft.
    event.preventDefault();
    mic.setPointerCapture(event.pointerId);
    press();
  });
  mic.addEventListener("lostpointercapture", release);
  // Keyboard and assistive technology: no pointer came first.
  mic.addEventListener("click", event => { if (event.detail === 0) toggle(); });
  addEventListener("keyup", event => { if (releasesKey(event, "dictate")) release(); });
  addEventListener("pagehide", () => { capture?.cancel(); testing?.cancel(); });

  // ---- Settings ------------------------------------------------------------
  const form = $<HTMLFormElement>("voice-settings");
  const fields = form.elements as HTMLFormControlsCollection & VoiceFields;
  /** A running microphone test. `stop` exists only while it records. */
  let testing: { cancel(): void; stop?: (() => void) | null } | null = null;
  /** The project whose dictionary the form shows. */
  let loadedFor: string | null = null;

  settings.autosave("voice-settings", async () => {
    const body = {
      language: fields.language.value, device: fields.device.value, unloadAfter: Number(fields.unloadAfter.value),
      trimSilence: fields.trimSilence.checked, removeFillers: fields.removeFillers.checked, cleanup: fields.cleanup.checked,
      dictionary: fields.dictionary.value,
      ...(loadedFor ? { projectDictionary: { id: loadedFor, text: fields.projectDictionary.value } } : {}),
    };
    status = await request<DictationStatus>("/api/dictation/settings", "PATCH", body);
    renderModels();
  }, { enabled: () => Boolean(status?.supported) });

  const languageName = new Intl.DisplayNames(["en"], { type: "language" });
  function renderLanguages() {
    const model = status!.models.find(({ id }) => id === status!.settings.model);
    const codes = [...model!.languages].sort((a, b) => languageName.of(a)!.localeCompare(languageName.of(b)!));
    fields.language.replaceChildren(...["", ...codes].map(code => {
      const option = el("option", code ? languageName.of(code) : "Detect automatically");
      option.value = code;
      return option;
    }));
    fields.language.value = status!.settings.language;
  }

  function renderModels() {
    const { engine, download } = status!;
    $("voice-state").textContent = !status!.supported ? "Voice input is not available on this system yet."
      : status!.state === "missing" ? "Download a model to dictate messages."
        : engine.state === "loaded" ? "The model is in memory and runs " + places[engine.device!] + "."
          : engine.state === "loading" ? "The model is loading…" : "The model is not in memory. It loads when you dictate.";
    $("voice-unload").hidden = engine.state === "unloaded";
    $("voice-download-error").textContent = status!.downloadError?.message ?? "";
    $("voice-models").replaceChildren(...status!.models.map(model => {
      const card = el("article", undefined, "voice-model");
      card.dataset.model = model.id;
      const used = model.installed && model.id === status!.settings.model;
      const heading = el("h3", model.name);
      if (used) heading.append(" ", el("span", "In use"));
      const actions = el("div", undefined, "row-actions");
      if (download?.model === model.id) actions.append(downloadRow());
      else {
        if (!model.installed) {
          const start = button(downloadLabel(model), () => void act("/download", { model: model.id }));
          start.disabled = Boolean(download) || !status!.supported;
          actions.append(start);
        } else if (!used) {
          actions.append(button("Use", () => void request("/api/dictation/settings", "PATCH", { model: model.id })
            .then(refresh, failure => notice(failure.message))));
        }
        if (model.installed || model.partial) {
          const remove = button(model.installed ? "Delete model" : "Delete partial download", () => void act("/delete", { model: model.id }), "danger");
          remove.ariaLabel = remove.textContent + " " + model.name;
          actions.append(remove);
        }
      }
      card.append(heading, el("p", model.summary + " " + megabytes(model.size) + "."), licence(model), actions);
      return card;
    }));
  }

  function renderSettings() {
    if (!status) return;
    form.querySelector("fieldset")!.disabled = !status.supported;
    const focused = $("voice-models").contains(document.activeElement);
    renderModels();
    if (focused && !$("voice-models").contains(document.activeElement)) $("voice-models").querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    $<HTMLButtonElement>("voice-test").disabled = status.state !== "ready" && !testing;
    $("voice-directory").textContent = status.directory;
    // Never overwrite fields that hold an edit.
    if (form.contains(document.activeElement) && document.activeElement!.matches("textarea, input, select") && loadedFor === projectId()) return;
    const values = status.settings;
    renderLanguages();
    fields.device.value = values.device;
    fields.unloadAfter.value = String(values.unloadAfter);
    for (const key of ["trimSilence", "removeFillers", "cleanup"] as const) fields[key].checked = values[key];
    fields.dictionary.value = values.dictionary;
    loadedFor = projectId() ?? null;
    fields.projectDictionary.value = (loadedFor && values.projectDictionaries[loadedFor]) ?? "";
    fields.projectDictionary.disabled = !loadedFor;
    $("voice-project-label").textContent = loadedFor ? "Words for “" + projectName() + "”" : "Words for this project";
  }
  $("voice-unload").onclick = () => void act("/unload");

  $("voice-test").onclick = async () => {
    const control = $<HTMLButtonElement>("voice-test"), meter = $<HTMLMeterElement>("voice-test-level"), output = $("voice-test-result");
    if (testing?.stop) return testing.stop();
    if (testing) return;
    output.textContent = "Starting the microphone…";
    let recording: Capture | undefined;
    testing = { cancel: () => recording?.cancel() };
    try {
      recording = await startCapture({ onLevel: peak => { meter.value = Math.min(1, Math.sqrt(peak)); }, onEnd: () => testing?.stop?.() });
      void request("/api/dictation/prepare", "POST", {}).catch(() => {});
      meter.hidden = false;
      control.textContent = "Stop and transcribe";
      output.textContent = "Say a sentence. It stops by itself after 15 seconds.";
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 15_000);
        // Leaving the page ends the test.
        const away = setInterval(() => { if (!control.checkVisibility()) testing!.stop!(); }, 250);
        testing!.stop = () => { clearTimeout(timer); clearInterval(away); resolve(); };
      });
      testing.stop!();
      testing.stop = null;
      control.disabled = true;
      output.textContent = "Transcribing…";
      const { text, audioMs, durationMs, device } = await send(await recording.stop(), projectId());
      output.textContent = text ? "“" + text + "” · " + (audioMs / 1000).toFixed(1) + " s of speech took "
        + (durationMs / 1000).toFixed(1) + " s " + places[device] + "."
        : "No speech was recognized. Check that the right microphone is selected in your system settings.";
    } catch (failure) { output.textContent = (failure as Error).message; }
    testing = null;
    meter.hidden = true;
    control.disabled = false;
    control.textContent = "Test microphone and model";
    void refresh();
  };

  render();
  return {
    refresh,
    /** The shortcut was pressed. Letting it go after a while finishes, see release(). */
    shortcut: press,
    /** Escape discards a recording or stops its transcription. */
    escape() {
      if (state === "recording" || state === "starting" || state === "transcribing") { cancel(); return true; }
      if (state === "setup" || state === "error") { audio = null; setState("idle"); focusComposer(); return true; }
      return false;
    },
    /** A new chat got its ID: a running dictation follows its draft. */
    moved(from: string, to: string) { if (target?.key === from) target.key = to; },
  };
}
