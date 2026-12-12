import { redactStreamingReasoning } from "../sessions/index.js";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export type RpcObject = Record<string, unknown>;
export const object = (value: unknown): RpcObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RpcObject : {};
export const string = (value: unknown): string => typeof value === "string" ? value : "";
export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export class RuntimeRpcError extends Error {
  constructor(public readonly method: string, public readonly code: number | undefined) {
    super(`Runtime rejected ${method}${code === undefined ? "" : ` (RPC ${code})`}.`);
  }
}

export function runtimeRpc(options: { command: string; args: string[]; cwd: string; acp?: boolean }) {
  // The installed runtime owns authentication. Keep only a bounded diagnostic prefix.
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(?:PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LANGUAGE|LC_\w+|XDG_(?:CONFIG|DATA|STATE|CACHE|RUNTIME)_HOME|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|DISPLAY|WAYLAND_DISPLAY|CODEX_HOME|CLOUDSDK_CONFIG|SSL_CERT_(?:FILE|DIR))$/.test(name)));
  const child = spawn(options.command, options.args, { cwd: options.cwd, env: environment, stdio: ["pipe", "pipe", "pipe"] });
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    diagnostics += chunk.slice(0, 8192 - diagnostics.length);
  });
  function diagnostic() {
    const safe = redactStreamingReasoning(diagnostics)
      .replace(/(?:authorization|cookie|x-api-key|password|token|secret)["']?\s*[:=].*/gi, "[redacted]")
      .replace(/[\x00-\x1f]+/g, " ").trim().slice(0, 1024);
    return safe ? ` Diagnostic: ${safe}` : "";
  }
  const pending = new Map<number, { method: string; resolve(error?: Error, value?: RpcObject): void }>();
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  let nextId = 0;
  let closed: Error | undefined;
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let onNotification = (_method: string, _params: RpcObject) => {};
  let onRequest = async (_method: string, _params: RpcObject): Promise<RpcObject | undefined> => undefined;
  let onClose = (_error: Error) => {};

  function close(error: Error) {
    if (closed) return;
    closed = error;
    for (const { resolve } of pending.values()) resolve(error);
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
      kill.unref();
      child.once("close", () => clearTimeout(kill));
    }
    onClose(error);
  }
  child.on("error", () => close(new Error(`Could not launch ${options.command}. Install the official CLI and check PATH.`)));
  child.on("close", () => close(new Error(`${options.command} disconnected. Reopen this chat to resume its saved thread.${diagnostic()}`)));
  child.stdin.on("error", () => close(new Error(`${options.command} stopped accepting requests.`)));
  function send(message: RpcObject) {
    if (closed) return;
    child.stdin.write(JSON.stringify(options.acp ? { jsonrpc: "2.0", ...message } : message) + "\n");
  }
  function dispatch(line: string) {
    if (!line.trim()) return;
    const message = object(JSON.parse(line));
    const method = string(message.method);
    const id = message.id;
    if (method) {
      const params = object(message.params);
      if (typeof id !== "number" && typeof id !== "string") {
        onNotification(method, params);
        return;
      }
      void onRequest(method, params).then(
        (result) => send(result === undefined
          ? { id, error: { code: -32601, message: "Client method unavailable" } } : { id, result }),
        () => send({ id, error: { code: -32603, message: "Client request failed" } }),
      );
    } else if (typeof id === "number") {
      const error = object(message.error);
      const request = pending.get(id);
      request?.resolve(message.error
        ? new RuntimeRpcError(request.method, typeof error.code === "number" ? error.code : undefined)
        : undefined, object(message.result));
    }
  }
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      const lines = (remainder + decoder.write(chunk)).split("\n");
      remainder = lines.pop() ?? "";
      if (remainder.length > 4_000_000) throw new Error();
      for (const line of lines) {
        if (line.length > 4_000_000) throw new Error();
        dispatch(line);
      }
    } catch { close(new Error(`${options.command} returned invalid runtime data.`)); }
  });
  return {
    request(method: string, params: RpcObject, timeout = 20_000): Promise<RpcObject> {
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${options.command} timed out during ${method}.`));
        }, timeout);
        pending.set(id, {
          method,
          resolve(error, value) {
            clearTimeout(timer);
            pending.delete(id);
            if (error) reject(error);
            else resolve(value ?? {});
          },
        });
        send({ id, method, params });
      });
    },
    notify: (method: string, params: RpcObject = {}) => send({ method, params }),
    notifications(handler: typeof onNotification) { onNotification = handler; },
    requests(handler: typeof onRequest) { onRequest = handler; },
    disconnected(handler: typeof onClose) { onClose = handler; },
    async finish() {
      if (closed) return;
      child.stdin.end();
      const timer = setTimeout(() => close(new Error("Runtime transport shutdown timed out.")), 3000);
      timer.unref();
      try { await exited; }
      finally { clearTimeout(timer); }
    },
    stop() { close(new Error("Runtime connection closed.")); },
  };
}

export function runtimeAbort(signal: AbortSignal, cancel: () => void, stop: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    cancel();
    timer = setTimeout(stop, 2500);
    timer.unref();
  };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
}

export async function runtimeExecutable(command: string) {
  const roots = (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute);
  roots.push(path.join(os.homedir(), ".local", "bin"));
  for (const root of new Set(roots)) {
    const executable = path.join(root, command);
    try { await access(executable, constants.X_OK); return executable; }
    catch { /* Continue with the next system path. */ }
  }
}
