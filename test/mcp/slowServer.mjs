import readline from "node:readline";
import { fileURLToPath } from "node:url";

// MCP server for time limits and server requests. `slowServer()` returns a handler for in-process HTTP tests; run as a
// program it speaks stdio. Tools:
//   work   answers after `ms`, reporting progress every `every` ms if set
//   seen   answers with what the client sent on its own: cancelled request IDs and answers to server requests
//   ask    sends the server request `method`, with the ID of this call if `sameId`, and answers after the client did
//   hang   never answers, and nothing else is answered from then on until `state.hung` is cleared
const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const tool = (name) => ({ name, inputSchema: { type: "object" } });

/** `serial`: like a single-threaded server, answer nothing else while a call is open. */
export function slowServer({ serial = false } = {}) {
  const state = { connects: 0, pings: 0, cancelled: [], answers: [], hung: false };
  let asking;
  let queue = Promise.resolve();
  const tools = {
    async work({ ms, every, listChanged }, id, params, send) {
      if (listChanged) send({ method: "notifications/tools/list_changed" });
      const timer = every && setInterval(() => send({ method: "notifications/progress",
        params: { progressToken: params._meta?.progressToken, progress: 1 } }), every);
      // A cancelled call must not keep an in-process server's test alive.
      await new Promise((resolve) => setTimeout(resolve, ms).unref());
      clearInterval(timer);
      return text("done");
    },
    seen: async () => text({ connects: state.connects, cancelled: state.cancelled, answers: state.answers }),
    async ask({ method, sameId }, id, _params, send) {
      const answered = new Promise((resolve) => { asking = resolve; });
      send({ id: sameId ? id : 9000, method, params: {} });
      return text(await answered);
    },
  };
  async function answer({ id, method, params }, send) {
    if (method === "initialize") {
      state.connects++;
      send({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } } } });
    } else if (method === "tools/list") send({ id, result: { tools: ["work", "seen", "ask", "hang"].map(tool) } });
    else if (method === "tools/call") {
      if (params.name === "hang") state.hung = true;
      else send({ id, result: await tools[params.name](params.arguments, id, params, send) });
    } else if (method === "ping") {
      state.pings++;
      send({ id, result: {} });
    }
  }
  /** Handles one client message; `send` gets the messages it causes. */
  return Object.assign((message, send) => {
    if (message.method === "notifications/cancelled") state.cancelled.push(message.params.requestId);
    else if (message.method === undefined) {
      const { jsonrpc: _version, ...reply } = message;
      state.answers.push(reply);
      asking?.(reply);
    } else if (!state.hung) {
      if (serial) queue = queue.then(() => answer(message, send));
      else void answer(message, send);
    }
  }, { state });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const handle = slowServer();
  readline.createInterface({ input: process.stdin }).on("line", (line) =>
    handle(JSON.parse(line), (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")));
}
