/**
 * Local speech recognition in a child process, so a slow model or a crash in
 * native code never touches the app. Talks to service.ts over Node IPC only:
 * it opens no network connection and writes no file.
 */
import { Aborted, BackendError, OutOfMemory, TranscribeModel } from "transcribe-cpp";
import { planChunks, SAMPLE_RATE, toFloat } from "./audio.js";

export type WorkerRequest =
  | { type: "load"; model: string; vad: string; device: "gpu" | "cpu" }
  | { type: "transcribe"; id: number; pcm: Int16Array; language?: string; vocabulary: string[]; trimSilence: boolean }
  | { type: "cancel"; id: number };

export type WorkerReply =
  | { type: "loaded"; backend: string }
  | { type: "load_failed"; reason: "device" | "model" }
  | { type: "progress"; id: number; done: number; total: number }
  | { type: "result"; id: number; text: string; language: string }
  | { type: "failed"; id: number; reason: "device" | "cancelled" | "model" };

const send = (message: WorkerReply) => { if (process.connected) process.send!(message); };
// Error text from native code can contain paths, so only its kind is reported.
const reasonOf = (error: unknown) => error instanceof BackendError || error instanceof OutOfMemory ? "device" as const : "model" as const;

let speech: TranscribeModel | undefined;
let vad: TranscribeModel | undefined;
let current: { id: number; controller: AbortController } | undefined;

async function load(request: Extract<WorkerRequest, { type: "load" }>) {
  try {
    vad = await TranscribeModel.load(request.vad, { backend: "cpu" });
    speech = await TranscribeModel.load(request.model, { backend: request.device === "cpu" ? "cpu" : "auto" });
    // The first run on a GPU compiles its shaders, which takes seconds. Do it
    // now, while the user is still speaking.
    if (!/^cpu/i.test(speech.backend)) await speech.transcribe(new Float32Array(SAMPLE_RATE), {});
    send({ type: "loaded", backend: speech.backend });
  } catch (error) {
    send({ type: "load_failed", reason: reasonOf(error) });
  }
}

async function transcribe(request: Extract<WorkerRequest, { type: "transcribe" }>) {
  const { id } = request;
  const controller = new AbortController();
  current = { id, controller };
  try {
    const pcm = toFloat(request.pcm);
    const session = vad!.createVadSession();
    const { segments } = await session.run(pcm, { signal: controller.signal, minSilenceMs: 300 });
    const chunks = planChunks(segments.map(({ startSample, endSample }) => ({ start: startSample, end: endSample })),
      pcm.length, request.trimSilence);
    const parts: string[] = [];
    let language = "";
    for (const [index, { start, end }] of chunks.entries()) {
      if (controller.signal.aborted) throw new Aborted("cancelled");
      send({ type: "progress", id, done: index, total: chunks.length });
      const result = await speech!.transcribe(pcm.subarray(start, end), {
        signal: controller.signal,
        ...(request.language ? { language: request.language } : {}),
        ...(request.vocabulary.length && speech!.supports("vocabulary") ? { vocabulary: request.vocabulary } : {}),
      });
      language ||= result.language;
      const text = result.text.trim();
      if (text) parts.push(text);
    }
    send({ type: "result", id, text: parts.join(" "), language });
  } catch (error) {
    send({ type: "failed", id, reason: controller.signal.aborted || error instanceof Aborted ? "cancelled" : reasonOf(error) });
  } finally { current = undefined; }
}

process.on("message", (message: WorkerRequest) => {
  if (message.type === "load") void load(message);
  else if (message.type === "transcribe") void transcribe(message);
  else if (current?.id === message.id) current.controller.abort();
});
// The app is gone: leave without waiting for the running model.
process.on("disconnect", () => process.exit(0));
