/** Recordings are 16 kHz mono PCM, signed 16-bit little-endian. */
export const SAMPLE_RATE = 16_000;
export const MAX_RECORDING_SECONDS = 300;
/** Five minutes plus one second for the last audio block. */
export const MAX_AUDIO_BYTES = (MAX_RECORDING_SECONDS + 1) * SAMPLE_RATE * 2;
/** Whisper reads at most 30 seconds at once. */
const MAX_CHUNK = 28 * SAMPLE_RATE;
const PADDING = Math.round(0.2 * SAMPLE_RATE);
/** A shorter pause stays inside a chunk, so the model keeps the sentence. */
const LONG_PAUSE = 2 * SAMPLE_RATE;

export interface Span { start: number; end: number }

export function toFloat(pcm: Int16Array): Float32Array {
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
  return samples;
}

/**
 * Split a recording into chunks for the model, cutting at pauses. With
 * `trimSilence`, long pauses are left out; otherwise the chunks cover the
 * whole recording. No detected speech means no chunks.
 */
export function planChunks(speech: readonly Span[], total: number, trimSilence = true): Span[] {
  const spans = speech.map(({ start, end }) => ({ start: Math.max(0, start), end: Math.min(total, end) }))
    .filter(({ start, end }) => end > start).sort((a, b) => a.start - b.start);
  if (!spans.length) return [];
  // Neighbours share the pause between them, so no sample is sent twice.
  const parts = spans.map((span, index) => {
    const before = index ? Math.floor((spans[index - 1].end + span.start) / 2) : 0;
    const after = index < spans.length - 1 ? Math.floor((span.end + spans[index + 1].start) / 2) : total;
    return trimSilence
      ? { start: Math.max(before, span.start - PADDING), end: Math.min(after, span.end + PADDING) }
      : { start: before, end: after };
  }).flatMap((part) => {
    const pieces: Span[] = [];
    for (let start = part.start; start < part.end; start += MAX_CHUNK) {
      pieces.push({ start, end: Math.min(part.end, start + MAX_CHUNK) });
    }
    return pieces;
  });
  const chunks: Span[] = [];
  for (const part of parts) {
    const last = chunks.at(-1);
    if (last && part.start - last.end <= LONG_PAUSE && part.end - last.start <= MAX_CHUNK) last.end = part.end;
    else chunks.push({ ...part });
  }
  return chunks;
}
