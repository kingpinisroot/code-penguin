// PENGUIN: leveled logging with timestamps.
export function log(
  level: "debug" | "info" | "warn" | "error",
  msg: string,
): void {
  if (level === "debug" && process.env.PENGUIN_LOG !== "debug") return;
  const timestamp = new Date().toISOString();
  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(`[${timestamp}] [${level}] ${msg}\n`);
}
