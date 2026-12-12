export class RequestError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError(400, "Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}
