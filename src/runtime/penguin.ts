import { Writable } from "node:stream";
import { main } from "../cli.js";
import { defineRuntime } from "./agent.js";
import { object, string } from "./rpc.js";
import { nativeCapabilities } from "./capabilities.js";

export const penguinRuntime = defineRuntime({
  features: { requiresWorkspace: false, localTools: true, commands: true, regenerate: true },
  id: "penguin", label: "Penguin", session: "local", modelSource: "provider",
  // Guidance is queued by the desktop server and delivered by the agent loop
  // at the next model-turn boundary (src/core/guidance.ts).
  mcp: "local", steering: true, steeringMode: "queued", capabilities: nativeCapabilities,
  async models(_cwd, context) { return context?.providers() ?? []; },
  async run(turn) {
    const native = turn.native;
    const notice = (name: string, data: unknown) => turn.onEvent({ type: "notice", name, data });
    let error: string | undefined;
    function output(stderr = false) {
      return new Writable({
        write(chunk, _encoding, done) {
          for (const line of String(chunk).trim().split("\n")) {
            if (!line) continue;
            let message;
            try { message = JSON.parse(line); } catch { message = { type: "log", data: line }; }
            if (message.type === "error") error = String(message.error ?? line);
            else notice(message.type ?? (stderr ? "log" : "tools"), stderr ? message.data ?? line : message);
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
          } else if (type !== "agent_thought") notice(type, data);
        } },
        onSession: turn.onThread,
        onAssistantStart: (index) => turn.onEvent({ type: "start", turn: index }),
        onReasoning: (index, delta) => turn.onEvent({ type: "reasoning", turn: index, delta, snapshot: true }),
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
    return { state: code === 130 ? "cancelled" : code ? "failed" : "completed", code, error };
  },
});
