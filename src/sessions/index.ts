// PENGUIN: session persistence types (M2).
export interface SessionMeta {
  id: string;
  createdAt: string;
  model: string;
  title?: string;
}
