// The same turn index serves timeline replay and the stream that extends it.
// A user-only turn (e.g. the first of two queued messages) has no assistant yet.
export function conversationTurns(root, el, heading) {
  const turns = new Map();
  let current;
  function reset() {
    turns.clear();
    current = undefined;
    root.replaceChildren();
  }
  function begin(id, cause) {
    // Older timelines and segments without a preceding user can lack an ID.
    if (id && !turns.has(id) && current && !current.section.dataset.turnId &&
        (cause === "continue" || cause === "regenerate")) {
      current.section.dataset.turnId = id;
      turns.set(id, current);
    }
    if (id && turns.has(id)) {
      current = turns.get(id);
      return current;
    }
    const section = el("section", undefined, "chat-turn");
    if (id) section.dataset.turnId = id;
    root.append(section);
    current = { section };
    if (id) turns.set(id, current);
    return current;
  }
  function resolve(id) {
    return id ? turns.get(id) ?? begin(id) : current ?? begin();
  }
  function user(item, node) {
    const turn = item.turnId ? resolve(item.turnId) : begin(item.id);
    current = turn;
    if (node) turn.section.prepend(node);
  }
  function model(turn, label) {
    if (!turn || !label) return;
    turn.label = label;
    if (!turn.header) return;
    let field = turn.header.querySelector(".response-model");
    if (!field) {
      field = el("small", undefined, "response-model");
      turn.header.querySelector(".author").after(field);
    }
    field.textContent = label;
  }
  function assistant(turn, runtime, label) {
    if (!turn.block) {
      turn.block = el("div", undefined, "message assistant");
      turn.header = heading(label || turn.label, runtime);
      turn.block.append(turn.header);
      turn.section.append(turn.block);
    } else model(turn, label);
    return turn.block;
  }
  function divider(node) {
    current = undefined;
    root.append(node);
  }
  return { reset, begin, resolve, user, model, assistant, divider };
}

export function toolOutcome(value, bash) {
  let result = value;
  if (typeof value === "string") {
    try { result = JSON.parse(value); } catch { /* Legacy plain text. */ }
  }
  const exit = result?.exitCode;
  const outcome = result?.details?.outcome;
  if (bash && Number.isInteger(exit)) {
    const label = exit === 124 ? "Timed out" : exit === 130 ? "Stopped" : exit ? "Failed" : "Completed";
    const streams = ["stdout", "stderr"].filter(key => typeof result[key] === "string" && result[key])
      .map(key => key + "\n" + result[key]);
    return { label, detail: "exit " + exit, output: streams.join("\n\n") };
  }
  if (result?.error) {
    const stopped = result.error === "Run stopped" || outcome === "cancelled";
    return { label: stopped ? "Stopped" : "Failed", detail: outcome };
  }
  return { label: "Completed" };
}
