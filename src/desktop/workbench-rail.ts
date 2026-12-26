// The tool rail right of the workbench: one toggle per tool, the badges of what happens inside a tool,
// and the keyboard behavior of a vertical toolbar. The stage decides what a toggle does.
import { toolOf, type ToolName, type WorkbenchLeaf } from "./workbench-layout.js";
import type { WorkbenchDeps } from "./workbench-ui-types.js";

export interface RailView {
  /** Leaves on screen. Their tools are pressed. */
  open: readonly WorkbenchLeaf[];
  /** A drawer or sheet leaves no room for the rail, and Settings have no workbench. */
  hidden: boolean;
}

export interface ToolRail {
  readonly element: HTMLElement;
  render(view: RailView): void;
  /** Number of changed files of the project. */
  changes(count: number): void;
}

export function mountToolRail({ $ }: Pick<WorkbenchDeps, "$">, toggle: (tool: ToolName) => void): ToolRail {
  const rail = $("tool-rail");
  const items = [...rail.querySelectorAll<HTMLButtonElement>(".rail-item")];
  const item = (tool: ToolName) => $<HTMLButtonElement>("rail-" + tool);
  let changed = 0;

  /** The one item Tab reaches. The arrow keys move between the others. */
  function rove(target: HTMLElement) {
    for (const each of items) each.tabIndex = each === target ? 0 : -1;
  }
  rail.addEventListener("focusin", (event) => {
    const target = (event.target as Element).closest<HTMLElement>(".rail-item");
    if (target) rove(target);
  });
  // Enter and Space are the buttons' own clicks.
  rail.addEventListener("keydown", (event) => {
    const index = items.indexOf(event.target as HTMLButtonElement);
    const count = items.length;
    const next = ({ ArrowUp: (index + count - 1) % count, ArrowDown: (index + 1) % count, Home: 0, End: count - 1 } as
      Record<string, number | undefined>)[event.key];
    if (index < 0 || next === undefined || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    items[next].focus();
  });
  for (const each of items) each.onclick = () => toggle(each.dataset.rail as ToolName);

  function badge(tool: ToolName, count: number, running = false) {
    const control = item(tool);
    const node = control.querySelector<HTMLElement>(".rail-badge")!;
    node.dataset.badge = running ? "dot" : "count";
    const text = running || !count ? "" : count > 99 ? "99+" : String(count);
    if (node.textContent !== text) node.textContent = text;
    node.hidden = !running && !count;
    if (running) control.setAttribute("aria-description", "Running");
    else control.removeAttribute("aria-description");
  }
  // The tabs already carry what is running and how much there is. The rail repeats it.
  const marked = (id: string, name: string) => $(id).classList.contains(name);
  const counted = (id: string) => Number.parseInt($(id).textContent ?? "", 10) || 0;
  function badges() {
    badge("changes", changed, marked("tab-review", "review-running"));
    badge("browser", 0, marked("tab-browser", "browser-running"));
    badge("sidechat", 0, marked("tab-sidechat", "replying"));
    badge("context", counted("details-count") + counted("draft-count") + counted("artifacts-count"));
  }
  const observer = new MutationObserver(badges);
  for (const id of ["tab-review", "tab-browser", "tab-sidechat"]) {
    observer.observe($<HTMLElement>(id), { attributes: true, attributeFilter: ["class"] });
  }
  for (const id of ["details-count", "draft-count", "artifacts-count"]) {
    observer.observe($<HTMLElement>(id), { childList: true, characterData: true, subtree: true });
  }
  badges();

  return {
    element: rail,
    render({ open, hidden }) {
      rail.hidden = hidden;
      const pressed = new Set(open.map(toolOf));
      for (const each of items) each.ariaPressed = String(pressed.has(each.dataset.rail as ToolName));
    },
    changes(count) {
      changed = count;
      badges();
    },
  };
}
