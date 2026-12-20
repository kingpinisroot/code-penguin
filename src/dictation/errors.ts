export type DictationErrorCode = "model_missing" | "download_failed" | "checksum_mismatch" | "no_space" | "unsupported" |
  "busy" | "invalid_audio" | "too_long" | "model_failed" | "transcription_failed" | "cancelled" | "invalid_settings";

/** Messages are shown to the user: no file contents, transcripts or request headers. */
export class DictationError extends Error {
  constructor(readonly code: DictationErrorCode, message: string) {
    super(message);
    this.name = "DictationError";
  }
}

export const cancelled = () => new DictationError("cancelled", "Cancelled.");
