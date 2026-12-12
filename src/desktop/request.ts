export class RequestError extends Error {
  /**
   * `code` is a stable machine-readable identifier and `details` carries
   * structured context (for example a limit). Both are optional and are
   * added to the JSON error body only when present.
   */
  constructor(public status: number, message: string, public code?: string,
    public details?: Record<string, unknown>) { super(message); }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError(400, "Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}
