/**
 * Voice input on the server side: model files, the speech worker and the voice
 * settings. Recordings arrive as bytes in memory, go to the worker over IPC and
 * are dropped afterwards. They are never written to disk, logged or sent
 * anywhere; the only network traffic is a model download the user started.
 */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { MAX_AUDIO_BYTES, SAMPLE_RATE } from "./audio.js";
import { downloadSpeechFile, sizeOf } from "./download.js";
import { cancelled, DictationError } from "./errors.js";
import { SPEECH_MODELS, VAD_MODEL, type SpeechFile, type SpeechModel } from "./models.js";
import { applyDictionary, parseDictionary, removeFillers } from "./text.js";
import type { WorkerReply, WorkerRequest } from "./worker.js";

export interface DictationSettings {
  model: string;
  /** `auto` uses the GPU when it works and the processor otherwise. */
  device: "auto" | "cpu";
  /** ISO 639-1 code, or "" to detect it. */
  language: string;
  dictionary: string;
  projectDictionaries: Record<string, string>;
  removeFillers: boolean;
  trimSilence: boolean;
  /** Rewrite the transcript (text only) with the chat's model. */
  cleanup: boolean;
  /** Minutes without use before the model leaves memory. */
  unloadAfter: number;
}

export const DEFAULT_DICTATION_SETTINGS: Readonly<DictationSettings> = Object.freeze({
  model: SPEECH_MODELS[0].id, device: "auto", language: "", dictionary: "", projectDictionaries: {},
  removeFillers: true, trimSilence: true, cleanup: false, unloadAfter: 5,
});

const DICTIONARY_LENGTH = 16_000;
const PROJECT_DICTIONARIES = 64;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** A cancelled run that does not stop within this time loses its process. */
const CANCEL_GRACE_MS = 1500;
const LOAD_TIMEOUT_MS = 120_000;

export interface DictationStatus {
  supported: boolean;
  state: "missing" | "downloading" | "ready";
  download: { model: string; received: number; total: number } | null;
  /** Why the last download stopped. Cleared by the next one. */
  downloadError: { code: string; message: string } | null;
  /** The model in memory and what it runs on. */
  engine: { state: "unloaded" | "loading" | "loaded"; device: "gpu" | "cpu" | null };
  /** Progress of the running transcription in chunks. */
  transcribing: { done: number; total: number } | null;
  models: Array<Pick<SpeechModel, "id" | "name" | "summary" | "size" | "languages" | "licence" | "source" | "credit"> &
    { installed: boolean; partial: number }>;
  settings: DictationSettings;
  directory: string;
}

export interface Transcription {
  /** Empty when nobody spoke. */
  text: string;
  language: string;
  audioMs: number;
  durationMs: number;
  device: "gpu" | "cpu";
}

interface Engine {
  child: ChildProcess;
  key: string;
  device: "gpu" | "cpu";
  ready: Promise<void>;
  state: "loading" | "loaded";
}

export interface DictationServiceOptions {
  penguinHome: string;
  fetchImpl?: typeof fetch;
  models?: readonly SpeechModel[];
  vad?: SpeechFile;
  workerFile?: string;
  /** Overrides the check for the native package (tests). */
  supported?: boolean;
}

function validSettings(value: unknown, models: readonly SpeechModel[]): DictationSettings {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const defaults = { ...DEFAULT_DICTATION_SETTINGS, model: models[0].id };
  const model = models.find(({ id }) => id === input.model) ?? models.find(({ id }) => id === defaults.model) ?? models[0];
  const flag = (key: "removeFillers" | "trimSilence" | "cleanup") => typeof input[key] === "boolean" ? input[key] as boolean : defaults[key];
  const projects = input.projectDictionaries && typeof input.projectDictionaries === "object"
    ? Object.entries(input.projectDictionaries).filter(([id, text]) => PROJECT_ID.test(id) && typeof text === "string" && text.trim())
      .slice(-PROJECT_DICTIONARIES).map(([id, text]) => [id, (text as string).slice(0, DICTIONARY_LENGTH)]) : [];
  return {
    model: model.id,
    device: input.device === "cpu" ? "cpu" : "auto",
    language: typeof input.language === "string" && model.languages.includes(input.language) ? input.language : "",
    dictionary: typeof input.dictionary === "string" ? input.dictionary.slice(0, DICTIONARY_LENGTH) : "",
    projectDictionaries: Object.fromEntries(projects),
    removeFillers: flag("removeFillers"), trimSilence: flag("trimSilence"), cleanup: flag("cleanup"),
    unloadAfter: typeof input.unloadAfter === "number" && Number.isInteger(input.unloadAfter) && input.unloadAfter >= 1 &&
      input.unloadAfter <= 60 ? input.unloadAfter : defaults.unloadAfter,
  };
}

/** The worker needs the graphics driver's variables, and no API key. */
function workerEnv(): NodeJS.ProcessEnv {
  const keep = /^(PATH|HOME|LANG|LC_.*|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XDG_(RUNTIME|CACHE|DATA|CONFIG)_(DIR|HOME|DIRS)|LD_LIBRARY_PATH|VK_.*|MESA_.*|__NV_.*|__GLX_.*|DRI_PRIME)$/;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name))), ELECTRON_RUN_AS_NODE: "1",
    // The worker is stopped with SIGKILL, which can cut off a coverage file. Node passes this variable on unless it is set here.
    NODE_V8_COVERAGE: undefined,
  };
}

export class DictationService {
  private readonly root: string;
  private readonly directory: string;
  private readonly models: readonly SpeechModel[];
  private readonly vad: SpeechFile;
  private readonly workerFile: string;
  private readonly supported: boolean;
  private settingsCache?: DictationSettings;
  private saving: Promise<unknown> = Promise.resolve();
  private downloading?: { model: string; received: number; total: number; controller: AbortController; done: Promise<void> };
  private downloadError: DictationStatus["downloadError"] = null;
  private engine?: Engine;
  private job?: { id: number; done: number; total: number; controller: AbortController };
  private jobs = 0;
  private idle?: ReturnType<typeof setTimeout>;
  /** Set after the GPU failed; the processor is used until the app restarts or the setting changes. */
  private gpuFailed = false;

  constructor(private readonly options: DictationServiceOptions) {
    this.root = path.join(options.penguinHome, "speech");
    this.directory = path.join(this.root, "models");
    this.models = options.models ?? SPEECH_MODELS;
    this.vad = options.vad ?? VAD_MODEL;
    this.workerFile = options.workerFile ?? fileURLToPath(new URL("./dictation-worker.mjs", import.meta.url));
    const require = createRequire(this.workerFile);
    this.supported = options.supported ?? ["cpu-vulkan", "metal", "cpu"].some((build) => {
      try { require.resolve(`@transcribe-cpp/${process.platform}-${process.arch}-${build}/package.json`); return true; }
      catch { return false; }
    });
  }

  private get settingsFile() { return path.join(this.root, "settings.json"); }
  private file(source: SpeechFile) { return path.join(this.directory, source.file); }
  private async installed(source: SpeechFile) { return await sizeOf(this.file(source)) === source.size; }

  async settings(): Promise<DictationSettings> {
    return this.settingsCache ??= validSettings(await readFile(this.settingsFile, "utf8").then((text) => JSON.parse(text)).catch(() => ({})), this.models);
  }

  /** Change some settings; `projectDictionary` replaces the dictionary of one project. */
  update(input: Record<string, unknown>): Promise<DictationSettings> {
    const work = this.saving.then(async () => {
      const previous = await this.settings();
      const { projectDictionary, ...changes } = input;
      for (const [key, value] of Object.entries(changes)) {
        if (!Object.hasOwn(DEFAULT_DICTATION_SETTINGS, key) || key === "projectDictionaries" ||
            typeof value !== typeof DEFAULT_DICTATION_SETTINGS[key as keyof DictationSettings]) {
          throw new DictationError("invalid_settings", `The voice setting "${key.slice(0, 40)}" is not valid.`);
        }
        if (key === "dictionary" && (value as string).length > DICTIONARY_LENGTH) {
          throw new DictationError("invalid_settings", "The dictionary is too long.");
        }
      }
      let projectDictionaries = previous.projectDictionaries;
      if (projectDictionary !== undefined) {
        const { id, text } = (projectDictionary ?? {}) as Record<string, unknown>;
        if (typeof id !== "string" || !PROJECT_ID.test(id) || typeof text !== "string" || text.length > DICTIONARY_LENGTH) {
          throw new DictationError("invalid_settings", "The project dictionary is not valid.");
        }
        // The last one written is kept longest.
        const { [id]: _previous, ...others } = projectDictionaries;
        projectDictionaries = { ...others, [id]: text };
      }
      const next = validSettings({ ...previous, ...changes, projectDictionaries }, this.models);
      for (const key of Object.keys(changes) as Array<keyof DictationSettings>) {
        // Another model may not know the chosen language; every other value must arrive unchanged.
        if (next[key] !== changes[key]) throw new DictationError("invalid_settings", `The voice setting "${key}" is not valid.`);
      }
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const temp = `${this.settingsFile}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        await rename(temp, this.settingsFile);
      } finally { await rm(temp, { force: true }); }
      this.settingsCache = next;
      if (next.device !== previous.device) this.gpuFailed = false;
      if (next.model !== previous.model || next.device !== previous.device) { if (!this.job) this.stopEngine(); }
      else this.rest();
      return next;
    });
    this.saving = work.catch(() => undefined);
    return work;
  }

  async status(): Promise<DictationStatus> {
    const settings = await this.settings();
    const models = await Promise.all(this.models.map(async ({ id, name, summary, size, languages, licence, source, credit, ...file }) => ({
      id, name, summary, size, languages, licence, source, credit,
      installed: await this.installed({ ...file, size }), partial: Math.min(size, await sizeOf(`${this.file({ ...file, size })}.part`) ?? 0),
    })));
    const ready = models.some((model) => model.id === settings.model && model.installed) && await this.installed(this.vad);
    const { controller: _c, done: _d, ...download } = this.downloading ?? {} as NonNullable<DictationService["downloading"]>;
    return {
      supported: this.supported, state: this.downloading ? "downloading" : ready ? "ready" : "missing",
      download: this.downloading ? download : null, downloadError: this.downloadError,
      engine: { state: this.engine?.state ?? "unloaded", device: this.engine?.state === "loaded" ? this.engine.device : null },
      transcribing: this.job ? { done: this.job.done, total: this.job.total } : null,
      models, settings, directory: this.directory,
    };
  }

  private model(id: unknown): SpeechModel {
    const model = this.models.find((item) => item.id === id);
    if (!model) throw new DictationError("invalid_settings", "Choose one of the listed speech models.");
    return model;
  }

  private requireSupport() {
    if (!this.supported) throw new DictationError("unsupported", "Voice input is not available on this system yet.");
  }

  /** Start downloading a model and select it. Progress and failures are reported by status(). */
  async download(id: unknown): Promise<void> {
    this.requireSupport();
    const model = this.model(id);
    if (this.downloading) {
      if (this.downloading.model === model.id) return;
      throw new DictationError("busy", "Another speech model is downloading. Cancel it first.");
    }
    const controller = new AbortController();
    const files: SpeechFile[] = [this.vad, model];
    const task = { model: model.id, received: 0, total: files.reduce((sum, { size }) => sum + size, 0), controller, done: Promise.resolve() };
    this.downloading = task;
    this.downloadError = null;
    task.done = (async () => {
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await Promise.all([chmod(this.root, 0o700), chmod(this.directory, 0o700)]);
        let finished = 0;
        for (const file of files) {
          await downloadSpeechFile(file, {
            directory: this.directory, signal: controller.signal, fetchImpl: this.options.fetchImpl,
            onProgress: (received) => { task.received = finished + received; },
          });
          finished += file.size;
        }
        const { language } = await this.settings();
        await this.update({ model: model.id, language: model.languages.includes(language) ? language : "" });
      } catch (error) {
        if (!(error instanceof DictationError && error.code === "cancelled")) {
          this.downloadError = error instanceof DictationError ? { code: error.code, message: error.message }
            : { code: "download_failed", message: "The speech model could not be saved. Check the free space and folder permissions." };
        }
      } finally { this.downloading = undefined; }
    })();
  }

  /** Stop the download. The partial file stays, so the next one continues there. */
  async cancelDownload(): Promise<void> {
    this.downloading?.controller.abort();
    await this.downloading?.done;
  }

  /** Delete one model, its partial download included. */
  async remove(id: unknown): Promise<void> {
    const model = this.model(id);
    if (this.downloading?.model === model.id) throw new DictationError("busy", "This model is downloading. Cancel the download first.");
    const { model: selected } = await this.settings();
    if (selected === model.id) {
      if (this.job) throw new DictationError("busy", "Wait for the current transcription to finish.");
      this.stopEngine();
    }
    await Promise.all([rm(this.file(model), { force: true }), rm(`${this.file(model)}.part`, { force: true })]);
    this.downloadError = null;
  }

  /** Free the model's memory now. */
  unload(): void {
    if (this.job) throw new DictationError("busy", "Wait for the current transcription to finish.");
    this.stopEngine();
  }

  /** Load the model ahead of time, for example while the user is still speaking. */
  async prepare(): Promise<void> {
    await this.ensureEngine();
    this.rest();
  }

  private stopEngine() {
    clearTimeout(this.idle);
    const { engine } = this;
    this.engine = undefined;
    engine?.child.kill("SIGKILL");
  }

  private rest() {
    clearTimeout(this.idle);
    if (!this.engine || this.job) return;
    this.idle = setTimeout(() => { if (!this.job) this.stopEngine(); }, (this.settingsCache?.unloadAfter ?? 5) * 60_000);
    this.idle.unref?.();
  }

  private async ensureEngine(): Promise<Engine> {
    this.requireSupport();
    const settings = await this.settings();
    const model = this.model(settings.model);
    if (!await this.installed(model) || !await this.installed(this.vad)) {
      throw new DictationError("model_missing", "Download the speech model first.");
    }
    const device = settings.device === "cpu" || this.gpuFailed ? "cpu" : "gpu";
    const key = `${model.id}:${device}`;
    if (this.engine?.key !== key) {
      this.stopEngine();
      this.engine = this.startEngine(key, device, model);
    }
    const { engine } = this;
    try { await engine.ready; }
    catch (error) {
      if (this.engine === engine) this.stopEngine();
      if (device === "cpu" || (error as DictationError).code === "cancelled") throw error;
      this.gpuFailed = true;
      return this.ensureEngine();
    }
    return engine;
  }

  private startEngine(key: string, device: "gpu" | "cpu", model: SpeechModel): Engine {
    const child = fork(this.workerFile, [], {
      env: workerEnv(), execArgv: [], serialization: "advanced", cwd: this.directory,
      // Native code logs to stderr; nothing of it is kept.
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const engine: Engine = { child, key, device, state: "loading", ready: Promise.resolve() };
    engine.ready = new Promise<void>((resolve, reject) => {
      const failed = () => reject(new DictationError("model_failed", "The speech model could not be loaded. Delete and download it again if this continues."));
      const timer = setTimeout(() => { failed(); child.kill("SIGKILL"); }, LOAD_TIMEOUT_MS);
      timer.unref?.();
      child.on("message", (message: WorkerReply) => {
        if (message.type === "loaded") {
          clearTimeout(timer);
          engine.state = "loaded";
          if (/^cpu/i.test(message.backend)) engine.device = "cpu";
          resolve();
        } else if (message.type === "load_failed") { clearTimeout(timer); failed(); }
      });
      child.once("error", () => { clearTimeout(timer); failed(); });
      child.once("exit", () => {
        clearTimeout(timer);
        // Unloaded on purpose while it was still loading.
        if (this.engine === engine) { this.engine = undefined; failed(); } else reject(cancelled());
      });
    });
    engine.ready.catch(() => undefined);
    child.send({ type: "load", model: this.file(model), vad: this.file(this.vad), device } satisfies WorkerRequest, () => undefined);
    return engine;
  }

  private run(engine: Engine, pcm: Int16Array, job: NonNullable<DictationService["job"]>, settings: DictationSettings, vocabulary: string[]) {
    return new Promise<{ text: string; language: string }>((resolve, reject) => {
      const { child } = engine;
      const { signal } = job.controller;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const post = (message: WorkerRequest) => { if (child.connected) child.send(message); };
      const finish = (settle: () => void) => {
        clearTimeout(grace);
        signal.removeEventListener("abort", abort);
        child.off("message", receive).off("exit", exited);
        settle();
      };
      const abort = () => {
        post({ type: "cancel", id: job.id });
        grace = setTimeout(() => { if (this.engine === engine) this.stopEngine(); else child.kill("SIGKILL"); }, CANCEL_GRACE_MS);
      };
      const receive = (message: WorkerReply) => {
        if (!("id" in message) || message.id !== job.id) return;
        if (message.type === "progress") { job.done = message.done; job.total = message.total; }
        else if (signal.aborted) finish(() => reject(cancelled()));
        else if (message.type === "result") finish(() => resolve(message));
        else finish(() => reject(new DictationError("transcription_failed", "The recording could not be transcribed. Try again.")));
      };
      const exited = () => finish(() => {
        if (this.engine === engine) this.engine = undefined;
        reject(signal.aborted ? cancelled() : new DictationError("transcription_failed", "The speech model stopped unexpectedly. Try again."));
      });
      child.on("message", receive).once("exit", exited);
      if (signal.aborted) return finish(() => reject(cancelled()));
      signal.addEventListener("abort", abort, { once: true });
      post({ type: "transcribe", id: job.id, pcm, vocabulary, trimSilence: settings.trimSilence,
        ...(settings.language ? { language: settings.language } : {}) });
    });
  }

  /** Transcribe one recording (16 kHz mono s16le). One at a time. */
  async transcribe(audio: Buffer, options: { projectId?: string; signal?: AbortSignal } = {}): Promise<Transcription> {
    this.requireSupport();
    if (audio.length % 2 || audio.length < SAMPLE_RATE / 5) {
      throw new DictationError("invalid_audio", "The recording is empty or too short.");
    }
    if (audio.length > MAX_AUDIO_BYTES) throw new DictationError("too_long", "A recording can be up to 5 minutes long.");
    if (this.job) throw new DictationError("busy", "Another recording is being transcribed.");
    const job = { id: ++this.jobs, done: 0, total: 0, controller: new AbortController() };
    const stop = () => job.controller.abort();
    this.job = job;
    clearTimeout(this.idle);
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) stop();
    const started = Date.now();
    try {
      const settings = await this.settings();
      const entries = parseDictionary(`${(options.projectId && settings.projectDictionaries[options.projectId]) || ""}\n${settings.dictionary}`);
      const pcm = new Int16Array(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.length));
      const vocabulary = [...new Set(entries.map(({ term }) => term))];
      const attempt = async () => {
        const engine = await abortable(this.ensureEngine(), job.controller.signal);
        return { ...await this.run(engine, pcm, job, settings, vocabulary), device: engine.device };
      };
      const result = await attempt().catch((error) => {
        // A driver can fail during a run as well. Try the same recording on the processor once.
        if (settings.device === "cpu" || this.gpuFailed || job.controller.signal.aborted ||
            (error as DictationError).code !== "transcription_failed") throw error;
        this.gpuFailed = true;
        return attempt();
      });
      const spoken = settings.removeFillers ? removeFillers(result.text, settings.language || result.language) : result.text;
      return {
        text: applyDictionary(spoken, entries), language: result.language || settings.language, device: result.device,
        audioMs: Math.round(audio.length / 2 / SAMPLE_RATE * 1000), durationMs: Date.now() - started,
      };
    } finally {
      options.signal?.removeEventListener("abort", stop);
      this.job = undefined;
      this.rest();
    }
  }

  async shutdown(): Promise<void> {
    this.job?.controller.abort();
    this.stopEngine();
    await this.cancelDownload();
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const stop = () => reject(cancelled());
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
