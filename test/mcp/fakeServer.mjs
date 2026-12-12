import readline from "node:readline";

// Minimal MCP stdio server fixture. Protocol: one JSON object per line.
// Flags:
//   --error-list    tools/list returns a JSON-RPC error
//   --invalid-list  tools/list returns a malformed result
//   --hang-call     tools/call never answers (for client timeout tests)
const lines = readline.createInterface({ input: process.stdin });
let initialized = false;

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

const errorList = process.argv.includes("--error-list");
const invalidList = process.argv.includes("--invalid-list");
const hangCall = process.argv.includes("--hang-call");
const resources = process.argv.includes("--resources");
const echoEnv = process.argv.find((arg) => arg.startsWith("--echo-env="))?.slice("--echo-env=".length);

lines.on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) },
        serverInfo: { name: "fake", version: "1.0.0" },
      },
    });
    return;
  }
  if (request.method === "notifications/initialized") {
    initialized = true;
    return;
  }
  if (request.method === "tools/list") {
    if (errorList) {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "list failed" } });
      return;
    }
    if (invalidList) {
      send({ jsonrpc: "2.0", id: request.id, result: { tools: "not-an-array" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo a value",
            inputSchema: {
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
            },
          },
          {
            name: "fail",
            description: "Return a tool-level error result",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "rpcFail",
            description: "Answer with a JSON-RPC error",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (request.method === "tools/call") {
    if (hangCall) return;
    const name = request.params?.name;
    if (name === "echo") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: { content: [{ type: "text", text: String(echoEnv ? process.env[echoEnv] : request.params.arguments?.value ?? "") }] },
      });
    } else if (name === "fail") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: { content: [{ type: "text", text: "tool failed" }], isError: true },
      });
    } else if (name === "rpcFail") {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32010, message: "call exploded" } });
    } else {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "unknown tool" } });
    }
    return;
  }
  if (request.method === "resources/list" && resources) {
    const result = request.params.cursor === "page-2"
      ? { resources: [{ uri: "fixture://secret-uri/document", name: "Fixture document", mimeType: "text/plain" }] }
      : { resources: [{ uri: "fixture://summary", name: "Summary" }, { name: "Invalid resource" }], nextCursor: "page-2" };
    send({ jsonrpc: "2.0", id: request.id, result });
    return;
  }
  send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "method not found" } });
});
