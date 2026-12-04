// PENGUIN: UI renderers - TTY, plain, --json (M4).
export interface UiEvent { type: string; data?: unknown }

export interface Ui {
  onEvent(ev: UiEvent): Promise<void>;
}
