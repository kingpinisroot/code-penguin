import { Writable } from "node:stream";
import { main } from "../cli.js";
import { defineRuntime, type RuntimeTerminal } from "./agent.js";
import { object, string } from "./rpc.js";
import { nativeCapabilities } from "./capabilities.js";

export const penguinRuntime = defineRuntime({
  features: { requiresWorkspace: false, localTools: true, commands: true, regenerate: true },
  id: "penguin", label: "Penguin", session: "local", modelSource: "provider",
  // Guidance is queued by the desktop server and delivered by the agent loop
  // at the next model-turn boundary (src/core/guidance.ts).
  mcp: "local", steering: true, steeringMode: "queued", capabilities: nativeCapabilities,
  async models(_cwd, context) { return context?.providers?.() ?? []; },
  async run(turn) {
    const native = turn.native;
    const notice = (name: string, data: unknown) => turn.onEvent({ type: "notice", name, data });
    let error: string | undefined;
    let errorCode: string | undefined;
    let finalResult: { stopReason?: unknown; turns?: unknown; turnLimit?: Record<string, unknown> } | undefined;
    function output(stderr = false) {
      return new Writable({
        write(chunk, _encoding, done) {
          for (const line of String(chunk).trim().split("\n")) {
            if (!line) continue;
            let message;
            try { message = JSON.parse(line); } catch { message = { type: "log", data: line }; }
            if (message.type === "error") {
              error = String(message.error ?? line);
              if (typeof message.code === "string") errorCode = message.code;
              continue;
            }
            if (!stderr && message.type === "result") {
              finalResult = message;
              // The stream's result carries the typed limit, like other runtimes.
              const { limit } = nativeLimit(message);
              if (limit) message = { ...message, limit };
            }
            notice(message.type ?? (stderr ? "log" : "tools"), stderr ? message.data ?? line : message);
          }
          done();
        },
      });
    }
    const argv = native?.argv ?? ["run", "--json", `--cwd=${turn.cwd}`, "--permission-mode=bypass",
      `--sandbox=${turn.policy === "full-access" ? "off" : turn.policy}`,
      ...(turn.threadId ? [`--session=${turn.threadId}`] : [])];
    const code = await main({
      ...native, argv: turn.prompt ? [...argv, "--", turn.prompt] : argv,
      stdout: output(), stderr: output(true),
      desktop: {
        ...native?.desktop, signal: turn.signal, approveTool: turn.approve,
        messageAttachments: native?.desktop?.messageAttachments ?? turn.attachments,
        ui: { async onEvent({ type, data }) {
          if (type === "tool_start" || type === "tool_end" || type === "tool_error") {
            const tool = object(data);
            turn.onEvent({ type: "activity", id: string(tool.id), name: string(tool.name ?? tool.tool),
              status: type === "tool_start" ? "in progress" : type === "tool_error" ? "failed" : "completed",
              nativeEvent: { type, data } });
          } else if (type === "agent_started" || type === "agent_finished") {
            // Routed like tool events so the desktop stream attaches the conversation turn.
            const agent = object(data);
            turn.onEvent({ type: "activity", id: string(agent.id), name: string(agent.name),
              status: type === "agent_started" ? "in progress" : string(agent.status) || "completed", nativeEvent: { type, data } });
          } else if (type === "agent_event" || type === "agent_delta" || type === "agent_status") {
            // Nested helper activity also carries the conversation turn.
            const agent = object(data);
            turn.onEvent({ type: "activity", id: string(agent.id), name: type, status: "in progress", nativeEvent: { type, data } });
          } else if (type !== "agent_thought") notice(type, data);
        } },
        onSession: turn.onThread,
        onAssistantStart: (index) => turn.onEvent({ type: "start", turn: index }),
        // Appended deltas: no cumulative snapshot is rebuilt per chunk.
        onReasoningDelta: (index, delta) => turn.onEvent({ type: "reasoning", turn: index, delta }),
        onDelta: (delta, index) => turn.onEvent({ type: "text", turn: index, delta }),
        onResponse: (metadata) => turn.onEvent({ type: "usage", metadata }),
        onMessage: (message) => turn.onEvent({ type: "message", ...message }),
        onPreviewMessage: (event, index) => turn.onEvent({ type: "preview", event, turn: index }),
        onVariant: (eventIndex) => notice("variant_committed", { eventIndex }),
        onStatus: (status) => turn.onEvent({ type: "status", status }),
        onMcpConnection: (name, status) => notice("mcp_connection", { name, status }),
        onMcpResources: (name, result) => notice("mcp_resources", { name, ...result }),
      },
    });
    return { state: code === 130 ? "cancelled" : code ? "failed" : "completed", code, error, ...nativeLimit(finalResult, errorCode) };
  },
});

/** Map the CLI's JSON result and error code to the runtime stop reason and limit. */
export function nativeLimit(result: { stopReason?: unknown; turns?: unknown; turnLimit?: Record<string, unknown> } | undefined, errorCode?: string):
  Pick<RuntimeTerminal, "stopReason" | "limit"> {
  if (errorCode === "context_limit") return { limit: { kind: "context", source: "provider", continuable: false } };
  if (result?.stopReason === "paused") return { stopReason: "paused" };
  if (result?.stopReason === "truncated") return { stopReason: "truncated", limit: { kind: "output", source: "provider", continuable: true } };
  if (result?.stopReason !== "max-turns") return {};
  const stats = result.turnLimit ?? {};
  const count = (key: string) => typeof stats[key] === "number" ? stats[key] as number : 0;
  return { stopReason: "max-turns", limit: { kind: "turns", source: "application", continuable: true,
    turns: typeof result.turns === "number" ? result.turns : count("maxTurns"), maxTurns: count("maxTurns"), segmentTurns: count("segmentTurns"),
    autoContinued: count("autoContinued"), autoContinueLimit: count("autoContinueLimit"), skippedToolCalls: count("skippedToolCalls") } };
}
