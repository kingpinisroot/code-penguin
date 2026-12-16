// Claude Code stream-json transport: newline-delimited JSON frames over
// standard input and output, with `control_request` / `control_response`
// correlation by `request_id` (carried inside `response` on replies).
//
// This is deliberately separate from runtimeRpc: Claude frames are not
// JSON-RPC, correlate on a nested ID, and can carry large tool results.
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { object, runtimeDiagnostics, runtimeEnvironment, string, type RpcObject } from "./rpc.js";

/** The largest single frame accepted from the CLI. */
export const CLAUDE_LINE_LIMIT = 16 * 1024 * 1024;

export class ClaudeControlError extends Error {
  constructor(public readonly subtype: string, public readonly detail: string) {
    super(`Claude Code rejected ${subtype}.`);
  }
}

export interface ClaudeTransportOptions {
  command: string;
  args: string[];
  cwd: string;
  /** Explicit variables set by the adapter (never copied from the parent). */
  env?: Record<string, string>;
  lineLimit?: number;
}

/** Split a byte stream into bounded lines. Throws when a line exceeds the limit. */
export function lineSplitter(limit: number, onLine: (line: string) => void) {
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  return {
    write(chunk: Buffer | string) {
      const text = remainder + (typeof chunk === "string" ? chunk : decoder.write(chunk));
      const lines = text.split("\n");
      remainder = lines.pop() ?? "";
      if (remainder.length > limit) throw new Error("Line too long.");
      for (const line of lines) {
        if (line.length > limit) throw new Error("Line too long.");
        if (line.trim()) onLine(line);
      }
    },
    end() {
      const rest = remainder + decoder.end();
      remainder = "";
      if (rest.length > limit) throw new Error("Line too long.");
      if (rest.trim()) onLine(rest);
    },
  };
}

type ControlHandler = (request: RpcObject, context: { requestId: string; cancelled: AbortSignal }) => Promise<RpcObject>;

export function claudeTransport(options: ClaudeTransportOptions) {
  const label = "Claude Code";
  const child = spawn(options.command, options.args, {
    cwd: options.cwd, env: runtimeEnvironment("claude", options.env), stdio: ["pipe", "pipe", "pipe"],
  });
  const diagnostic = runtimeDiagnostics(child.stderr);
  const pending = new Map<string, { subtype: string; resolve(error?: Error, value?: RpcObject): void }>();
  const incoming = new Map<string, { controller: AbortController; request: RpcObject }>();
  let closed: Error | undefined;
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let onFrame = (_frame: RpcObject) => {};
  let onControl: ControlHandler = async () => { throw new Error("Unsupported control request."); };
  let onClose = (_error: Error) => {};

  function close(error: Error) {
    if (closed) return;
    closed = error;
    for (const { resolve } of pending.values()) resolve(error);
    pending.clear();
    for (const { controller } of incoming.values()) controller.abort();
    incoming.clear();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
      kill.unref();
      child.once("close", () => clearTimeout(kill));
    }
    onClose(error);
  }
  child.on("error", () => close(new Error("Could not launch claude. Install Claude Code and check PATH.")));
  child.on("close", () => close(new Error(`${label} disconnected. Reopen this chat to resume its saved session.${diagnostic()}`)));
  child.stdin.on("error", () => close(new Error(`${label} stopped accepting requests.`)));

  function send(frame: RpcObject) {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(JSON.stringify(frame) + "\n");
  }
  function reply(requestId: string, outcome: { response: RpcObject } | { error: string }) {
    send({ type: "control_response", response: "error" in outcome
      ? { subtype: "error", request_id: requestId, error: outcome.error }
      : { subtype: "success", request_id: requestId, response: outcome.response } });
  }
  function dispatch(line: string) {
    const frame = object(JSON.parse(line));
    const type = string(frame.type);
    if (type === "control_response") {
      const response = object(frame.response);
      const id = string(response.request_id);
      const request = pending.get(id);
      if (!request) return;
      request.resolve(response.subtype === "success" ? undefined
        : new ClaudeControlError(request.subtype, string(response.error).slice(0, 2000)), object(response.response));
    } else if (type === "control_request") {
      const id = string(frame.request_id);
      if (!id || incoming.has(id)) return;
      const controller = new AbortController();
      const request = object(frame.request);
      incoming.set(id, { controller, request });
      void onControl(request, { requestId: id, cancelled: controller.signal }).then(
        (response) => { if (!controller.signal.aborted) reply(id, { response }); },
        (error: unknown) => { if (!controller.signal.aborted) reply(id, { error: error instanceof Error ? error.message : "Request failed." }); },
      ).finally(() => { if (incoming.get(id)?.controller === controller) incoming.delete(id); });
    } else if (type === "control_cancel_request") {
      const id = string(frame.request_id);
      incoming.get(id)?.controller.abort();
      incoming.delete(id);
    } else {
      onFrame(frame);
    }
  }
  const lines = lineSplitter(options.lineLimit ?? CLAUDE_LINE_LIMIT, dispatch);
  child.stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    try { lines.write(chunk); }
    catch { close(new Error(`${label} returned invalid runtime data.`)); }
  });
  child.stdout.on("end", () => {
    if (closed) return;
    try { lines.end(); }
    catch { close(new Error(`${label} returned invalid runtime data.`)); }
  });

  return {
    /** Send a control request and wait for its correlated response. */
    request(subtype: string, payload: RpcObject = {}, timeout = 20_000): Promise<RpcObject> {
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${label} timed out during ${subtype}.`));
        }, timeout);
        timer.unref();
        pending.set(id, {
          subtype,
          resolve(error, value) {
            clearTimeout(timer);
            pending.delete(id);
            if (error) reject(error);
            else resolve(value ?? {});
          },
        });
        send({ type: "control_request", request_id: id, request: { subtype, ...payload } });
      });
    },
    /** Write a frame (for example a user message). */
    send,
    frames(handler: typeof onFrame) { onFrame = handler; },
    controls(handler: ControlHandler) { onControl = handler; },
    disconnected(handler: typeof onClose) { onClose = handler; },
    /** Incoming control requests still waiting for a decision. */
    pendingControls: () => incoming.size,
    /**
     * Answer every undecided incoming request now (for example "deny" on
     * abort). A later decision from its handler is dropped.
     */
    settlePending(answer: (request: RpcObject) => RpcObject | undefined) {
      for (const [id, { controller, request }] of [...incoming]) {
        const response = answer(request);
        controller.abort();
        incoming.delete(id);
        reply(id, response ? { response } : { error: "The turn was stopped." });
      }
    },
    get closed() { return Boolean(closed); },
    /** End the input and wait for the CLI to exit on its own. */
    async finish(timeout = 5000) {
      if (closed) return;
      child.stdin.end();
      const timer = setTimeout(() => close(new Error("Runtime transport shutdown timed out.")), timeout);
      timer.unref();
      try { await exited; }
      finally { clearTimeout(timer); }
    },
    /** Signal the process directly (SIGINT asks the CLI to stop the turn). */
    signal(name: NodeJS.Signals) {
      if (!closed && child.exitCode === null && child.signalCode === null) child.kill(name);
    },
    stop() { close(new Error("Runtime connection closed.")); },
    exited,
  };
}

export type ClaudeTransport = ReturnType<typeof claudeTransport>;
