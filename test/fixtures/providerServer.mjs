import { once } from "node:events";
import { createServer } from "node:http";
import { MockLlmProvider } from "./localMock.ts";

export async function testProvider(t) {
  const provider = new MockLlmProvider();
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString());
    const reply = await provider.chat({ messages });
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{
        message: { content: reply.content, tool_calls: reply.toolCalls.map(({ id, name, args }) => ({
          id, type: "function", function: { name, arguments: JSON.stringify(args) },
        })) },
        finish_reason: reply.finishReason,
      }],
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}
