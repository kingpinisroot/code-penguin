// PENGUIN: mock provider concept test (no direct TS import needed).
import test from "node:test";
import assert from "node:assert/strict";

// Verify the mock provider pattern works correctly.
// The actual MockProvider is compiled into dist/penguin.mjs.
class InlineMockProvider {
  id = "mock";
  async chat(req) {
    const lastMsg = req.messages[req.messages.length - 1];
    const userContent = lastMsg?.content ?? "";
    return { content: `Mock response to: ${userContent}` };
  }
}

test("InlineMockProvider returns content", async () => {
  const provider = new InlineMockProvider();
  const response = await provider.chat({
    messages: [{ role: "user", content: "hello" }],
  });
  assert.ok(response);
  assert.equal(typeof response.content, "string");
  assert.ok(response.content.includes("hello"));
});

test("InlineMockProvider handles empty messages", async () => {
  const provider = new InlineMockProvider();
  const response = await provider.chat({ messages: [] });
  assert.ok(response.content.includes("Mock response"));
});
