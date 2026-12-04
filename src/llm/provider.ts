// PENGUIN: provider abstraction - OpenAI-compatible, Anthropic, Ollama (M2).
export interface ChatRequest { messages: unknown[]; tools?: unknown[] }

export interface LlmProvider {
  id: string;
  chat(req: ChatRequest): Promise<unknown>;
}

export const PROVIDER_REGISTRY: Record<string, () => Promise<LlmProvider>> = {};
