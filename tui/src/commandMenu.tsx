import { useState } from "react";
import { useKeyboard } from "@opentui/react";
import { filterChoices, moveMenuCursor, type MenuChoice } from "./commands";

type MenuProps = {
  title: string;
  rows: readonly MenuChoice[];
  cursor: number;
};

const pageSize = 8;

export function CommandMenu({ title, rows, cursor }: MenuProps) {
  const selected = Math.min(cursor, rows.length - 1);
  const start = Math.max(0, Math.min(selected - 3, rows.length - pageSize));
  return (
    <box flexDirection="column" flexShrink={0} border borderStyle="rounded" borderColor="#55456b" paddingX={1}>
      <text fg="#c4a7ff">{title}</text>
      {rows.slice(start, start + pageSize).map((row, index) => {
        const active = start + index === selected;
        return (
          <text key={row.id} fg={active ? "#eee8f5" : "#b2aabb"} wrapMode="none">
            {(active ? "› " : "  ") + row.label}
            {row.description ? <span fg={active ? "#c4a7ff" : "#918b99"}>{"  " + row.description}</span> : null}
          </text>
        );
      })}
      {!rows.length ? <text fg="#918b99">No matches</text> : null}
      <text fg="#918b99">
        {rows.length > pageSize ? (selected + 1) + "/" + rows.length + " · " : ""}
        ↑/↓ move · Enter select · Esc close
      </text>
    </box>
  );
}

export function ActionPicker({ title, rows, onChoose, onClose }: Omit<MenuProps, "cursor"> & {
  onChoose: (choice: MenuChoice) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const matches = filterChoices(rows, query);
  useKeyboard((key) => {
    if (key.defaultPrevented) return;
    if (key.name === "escape") {
      key.preventDefault();
      onClose();
    } else if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      setCursor((index) => moveMenuCursor(index, key.name === "up" ? -1 : 1, matches.length));
    }
  });
  return (
    <box flexDirection="column" flexShrink={0}>
      <input focused value={query} placeholder="Filter…" onInput={(text) => { setCursor(0); setQuery(text); }}
        onSubmit={() => { const choice = matches[Math.min(cursor, matches.length - 1)]; if (choice) onChoose(choice); }} />
      <CommandMenu title={title} rows={matches} cursor={cursor} />
    </box>
  );
}
