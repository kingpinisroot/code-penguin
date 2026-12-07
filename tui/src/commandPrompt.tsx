import { useState } from "react";
import { useKeyboard, usePaste } from "@opentui/react";

export interface PromptSpec {
  title: string;
  hint?: string;
  initial?: string;
  secret?: boolean;
  submit: (value: string) => void;
}

export function CommandPrompt({ spec, close }: { spec: PromptSpec; close: () => void }) {
  const [value, setValue] = useState(spec.initial ?? "");
  useKeyboard((key) => {
    if (key.name === "escape") { key.preventDefault(); close(); return; }
    if (!spec.secret) return;
    key.preventDefault();
    if (key.name === "return") spec.submit(value.trim());
    else if (key.name === "backspace") setValue((previous) => previous.slice(0, -1));
    else if (key.ctrl && key.name === "u") setValue("");
    else if (!key.ctrl && !key.meta && /^\P{C}+$/u.test(key.sequence)) {
      setValue((previous) => (previous + key.sequence).slice(0, 4096));
    }
  });
  usePaste((event) => {
    if (!spec.secret) return;
    event.preventDefault();
    const text = new TextDecoder().decode(event.bytes).trim();
    if (/^\P{C}*$/u.test(text)) setValue((previous) => (previous + text).slice(0, 4096));
  });
  return <box flexDirection="column" flexShrink={0} border borderStyle="rounded" borderColor="#8f75cb" paddingX={1}>
    <text fg="#c4a7ff">{spec.title}</text>
    {spec.hint ? <text fg="#b5aabd">{spec.hint}</text> : null}
    {spec.secret ? <text fg="#eee8f5">{value ? "•".repeat(Math.min(value.length, 32)) : "Paste or type key"}</text>
      : <input focused value={value} onInput={setValue} onSubmit={() => spec.submit(value.trim())} maxLength={4096} />}
    <text fg="#918b99">Enter continue · Esc cancel</text>
  </box>;
}
