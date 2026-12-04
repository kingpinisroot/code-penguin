// PENGUIN: LLM provider registry - registers mock provider.
import { PROVIDER_REGISTRY } from "./provider.js";
import type { LlmProvider } from "./provider.js";
import { createMockProvider, MockLlmProvider } from "./localMock.js";

// Register mock provider (for M2 testing; real providers (openai, anthropic, ollama) will be added later)
PROVIDER_REGISTRY["mock"] = async (): Promise<LlmProvider> => {
  return new MockLlmProvider();
};

export { PROVIDER_REGISTRY };
export type { LlmProvider, MockLlmProvider };