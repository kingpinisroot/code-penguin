// Records the microphone as 16 kHz mono PCM in memory. Nothing is stored; the
// caller gets the samples once and the microphone is released right away.
import type { RecorderMessage } from "./dictation-recorder.js";

export const MAX_SECONDS = 300;
const RATE = 16_000;

export interface CaptureOptions {
  onLevel(level: number): void;
  onEnd(reason: "limit" | "unplugged"): void;
}

export interface Capture {
  readonly seconds: number;
  stop(): Promise<Int16Array<ArrayBuffer>>;
  cancel(): void;
}

const failures: Record<string, [code: string, message: string] | undefined> = {
  NotAllowedError: ["audio_permission", "Microphone access is blocked. Allow it in your system settings, then try again."],
  NotFoundError: ["no_microphone", "No microphone was found. Connect one, then try again."],
  NotReadableError: ["microphone_busy", "The microphone cannot be used right now. Another app may be using it."],
};

function failure(error: unknown): Error & { code: string } {
  const [code, message] = failures[(error as Error | undefined)?.name as string] ?? ["audio_failed", "The microphone could not be started."];
  return Object.assign(new Error(message), { code });
}

/**
 * Start recording. `onLevel(0..1)` runs about ten times a second; `onEnd` runs
 * when the recording must stop: the time limit, or an unplugged microphone.
 */
export async function startCapture({ onLevel, onEnd }: CaptureOptions): Promise<Capture> {
  let stream: MediaStream | undefined, context: AudioContext | undefined;
  const release = () => {
    for (const track of stream?.getTracks() ?? []) track.stop();
    if (context && context.state !== "closed") void context.close();
  };
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    context = new AudioContext({ sampleRate: RATE });
    await context.audioWorklet.addModule("/dictation-recorder.mjs");
    if (context.state !== "running") await context.resume();
  } catch (error) { release(); throw failure(error); }

  const blocks: Int16Array<ArrayBuffer>[] = [];
  let length = 0;
  let finished!: () => void;
  const ended = new Promise<void>(resolve => { finished = resolve; });
  const recorder = new AudioWorkletNode(context, "dictation-recorder", { numberOfInputs: 1, numberOfOutputs: 1 });
  let limited = false;
  recorder.port.onmessage = ({ data }: MessageEvent<RecorderMessage>) => {
    if (data.done) return finished();
    if (length >= MAX_SECONDS * RATE) return;
    blocks.push(data.pcm);
    length += data.pcm.length;
    onLevel(data.peak);
    if (length >= MAX_SECONDS * RATE && !limited) { limited = true; onEnd("limit"); }
  };
  context.createMediaStreamSource(stream).connect(recorder);
  // An unconnected node is not processed. It writes no output, so nothing is heard.
  recorder.connect(context.destination);
  stream.getAudioTracks()[0].addEventListener("ended", () => onEnd("unplugged"), { once: true });

  return {
    get seconds() { return length / RATE; },
    /** Finish and return the samples. */
    async stop() {
      recorder.port.postMessage("stop");
      await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 500))]);
      release();
      const pcm = new Int16Array(length);
      let at = 0;
      for (const block of blocks) { pcm.set(block, at); at += block.length; }
      blocks.length = 0;
      return pcm;
    },
    /** Throw the recording away. */
    cancel() { release(); blocks.length = 0; },
  };
}
