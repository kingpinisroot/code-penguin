// PENGUIN: UI event stream abstraction placeholder.
export interface UiEvent {
  type: string;
  data?: unknown;
}

export interface Ui {
  onEvent(ev: UiEvent): Promise<void>;
}
