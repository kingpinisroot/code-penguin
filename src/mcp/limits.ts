// PENGUIN: time limits of MCP requests.

/** Handshake, discovery and health checks. */
export const MCP_REQUEST_LIMIT_MS = 30_000;
/** A tool call to a server without its own `timeoutMs`. As long as the longest shell command. */
export const DEFAULT_MCP_CALL_LIMIT_MS = 300_000;
export const MIN_MCP_CALL_LIMIT_MS = 1_000;
/** The largest `timeoutMs`, and the longest a call can run while its server reports progress. */
export const MAX_MCP_CALL_LIMIT_MS = 3_600_000;

export function isMcpCallLimit(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= MIN_MCP_CALL_LIMIT_MS && (value as number) <= MAX_MCP_CALL_LIMIT_MS;
}

export interface Deadline {
  /** Start the limit again. The total stays fixed. */
  extend(): void;
  clear(): void;
}

/** Calls `expire` once, with the limit that ran out: `limitMs` after the start or last extension, `totalMs` at the latest. */
export function startDeadline(limitMs: number, totalMs: number, expire: (ms: number) => void): Deadline {
  const end = (ms: number) => {
    clear();
    expire(ms);
  };
  const total = setTimeout(end, totalMs, totalMs);
  let current = setTimeout(end, limitMs, limitMs);
  const clear = () => {
    clearTimeout(total);
    clearTimeout(current);
  };
  return {
    clear,
    extend() {
      clearTimeout(current);
      current = setTimeout(end, limitMs, limitMs);
    },
  };
}
