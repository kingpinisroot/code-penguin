// PENGUIN: LLM provider abstraction and registry placeholder.
export interface LlmProvider {
  id: string;
  chat(req: {
    messages: unknown[];
    tools?: unknown[];
  }): Promise<unknown>;
}

export const PROVIDER_REGISTRY: Record<
  string,
  () => Promise<LlmProvider>
> = {};
