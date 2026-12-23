export const TUI_PROTOCOL_VERSION = 1;
export const MAX_TUI_LINE_BYTES = 1024 * 1024;

export interface TuiRequest {
  id: string;
  type: string;
  payload?: Record<string, unknown>;
}

export interface TuiResponse {
  id?: string;
  type: "result" | "error" | "event";
  event?: string;
  data?: unknown;
  error?: string;
  version?: number;
}

function isTuiRequest(input: unknown): input is TuiRequest {
  if (!input || typeof input !== "object") return false;
  const value = input as Record<string, unknown>;
  return typeof value.id === "string" && /^[a-z0-9-]{1,80}$/i.test(value.id) &&
    typeof value.type === "string" && value.type.length <= 40 &&
    (value.payload === undefined ||
      (Boolean(value.payload) && typeof value.payload === "object" && !Array.isArray(value.payload)));
}

export function parseTuiRequest(line: string): TuiRequest {
  if (Buffer.byteLength(line, "utf8") > MAX_TUI_LINE_BYTES) throw new Error("TUI request exceeds the 1 MiB limit.");
  const value: unknown = JSON.parse(line);
  if (!isTuiRequest(value)) throw new Error("Invalid TUI protocol request.");
  return value;
}
