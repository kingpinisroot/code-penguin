// AudioWorklet: turns microphone blocks into 16 kHz mono s16le PCM. The audio
// graph already runs at 16 kHz, so this only converts and groups samples.
const BLOCK = 1600; // 100 ms

/** What the recorder posts to the page: samples, then one `done` after a stop. */
export type RecorderMessage =
  | { done?: undefined; pcm: Int16Array<ArrayBuffer>; peak: number }
  | { done: true };

// AudioWorkletGlobalScope is not part of lib.dom. These stay local to this module.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(
  name: string,
  processor: new () => AudioWorkletProcessor & {
    process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
  },
): void;

class DictationRecorder extends AudioWorkletProcessor {
  declare block: Int16Array<ArrayBuffer>;
  declare length: number;
  declare peak: number;
  declare active: boolean;

  constructor() {
    super();
    this.block = new Int16Array(BLOCK);
    this.length = 0;
    this.peak = 0;
    this.active = true;
    this.port.onmessage = () => {
      this.flush();
      this.active = false;
      this.port.postMessage({ done: true } satisfies RecorderMessage);
    };
  }

  flush(): void {
    if (!this.length) return;
    const pcm = this.block.slice(0, this.length);
    this.port.postMessage({ pcm, peak: this.peak } satisfies RecorderMessage, [pcm.buffer]);
    this.length = 0;
    this.peak = 0;
  }

  process([input]: Float32Array[][]): boolean {
    const samples = input[0];
    if (!this.active) return false;
    if (!samples) return true;
    for (const value of samples) {
      const sample = Math.max(-1, Math.min(1, value));
      this.peak = Math.max(this.peak, Math.abs(sample));
      this.block[this.length++] = Math.round(sample * 32767);
      if (this.length === BLOCK) this.flush();
    }
    return true;
  }
}

registerProcessor("dictation-recorder", DictationRecorder);
