// AudioWorklet: turns microphone blocks into 16 kHz mono s16le PCM. The audio
// graph already runs at 16 kHz, so this only converts and groups samples.
const BLOCK = 1600; // 100 ms

class DictationRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(BLOCK);
    this.length = 0;
    this.peak = 0;
    this.active = true;
    this.port.onmessage = () => {
      this.flush();
      this.active = false;
      this.port.postMessage({ done: true });
    };
  }

  flush() {
    if (!this.length) return;
    const pcm = this.block.slice(0, this.length);
    this.port.postMessage({ pcm, peak: this.peak }, [pcm.buffer]);
    this.length = 0;
    this.peak = 0;
  }

  process([input]) {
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
