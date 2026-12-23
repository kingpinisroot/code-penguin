import type { AppContext, AppQuery, ClosedBy } from "./app-types.js";
import type { ChoiceOption, ElementText, FieldLabel, FieldOptions, FieldValue, SourceKind, StatePanelOptions, ViewName } from "./renderer-types.js";

// The elements every view is built from, the icons of plugins and the shared dialog. The functions
// above the two mounts keep no state, so any part may import them.

/** A list row from `record()`. Its first element holds the heading and the description. */
interface RecordRow extends HTMLDivElement { readonly firstElementChild: HTMLDivElement }

// ---- Elements -------------------------------------------------------------------

export const $: AppQuery = <T extends HTMLElement | null>(id: string) => document.getElementById(id) as T;

export function icon(name: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: ElementText, cls?: string): HTMLElementTagNameMap[K];
export function el(tag: string, text?: ElementText, cls?: string): HTMLElement;
export function el(tag: string, text?: ElementText, cls?: string) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text as string | null;
  if (cls) item.className = cls;
  return item;
}

export function button(label: ElementText | undefined, action?: ((event: PointerEvent) => unknown) | null, cls?: string) {
  const item = el("button", label, cls);
  item.type = "button";
  item.onclick = action!;
  return item;
}

// One visual vocabulary for loading, empty and error states across every view.
export function statePanel(stateName: string, title: string, text?: string, actionLabel?: string | null,
  onAction?: ((event: PointerEvent) => unknown) | null, options: StatePanelOptions = {}) {
  const panel = el("div", undefined, "state-panel");
  panel.dataset.state = stateName;
  if (options.id) panel.id = options.id;
  if (stateName === "loading") {
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-busy", "true");
  }
  if (stateName === "error") panel.setAttribute("role", "alert");
  const copy = el("div", undefined, "state-copy");
  if (title) copy.append(el("strong", title, "state-title"));
  if (text) copy.append(el("p", text, "state-text"));
  panel.append(copy);
  if (actionLabel && onAction) {
    const action = button(actionLabel, onAction, (stateName === "empty" ? "primary " : "") + "state-action");
    if (options.disabled) {
      action.disabled = true;
      if (options.disabledTitle) {
        action.title = options.disabledTitle;
        action.setAttribute("aria-description", options.disabledTitle);
      }
    }
    panel.append(action);
  }
  return panel;
}

export function record(title: string, description?: string, actions: Node[] = [], status?: string): RecordRow {
  const row = el("div", undefined, "record");
  const copy = el("div");
  copy.append(el("h3", title));
  if (description) copy.append(el("p", description));
  row.append(copy);
  if (status) row.append(el("span", status, status === "Enabled" ? "status enabled" : "status"));
  if (actions.length) {
    const controls = el("div", undefined, "row-actions");
    controls.append(...actions);
    row.append(controls);
  }
  return row as RecordRow;
}

export function usageTable(rows: ReadonlyArray<readonly [label: string, value: ElementText]>) {
  const table = el("dl", undefined, "usage");
  for (const [label, value] of rows) table.append(el("dt", label), el("dd", value));
  return table;
}

export function trackDisclosure(menu: HTMLDetailsElement) {
  const summary = menu.querySelector("summary")!;
  const sync = () => summary.setAttribute("aria-expanded", String(menu.open));
  menu.addEventListener("toggle", sync);
  sync();
}

// The welcome composer is centered, so a tall picker can extend past the titlebar.
export function fitComposerMenus() {
  const available = $("composer").getBoundingClientRect().top - $("chat").getBoundingClientRect().top - 12;
  $("composer").style.setProperty("--menu-height", Math.max(100, available) + "px");
}

// ---- Form fields ----------------------------------------------------------------

export function field(label: string, name: string, value: FieldValue, opts: FieldOptions & { choices: readonly ChoiceOption[] }): FieldLabel<HTMLSelectElement>;
export function field(label: string, name: string, value: FieldValue, opts: FieldOptions & { multiline: true }): FieldLabel<HTMLTextAreaElement>;
export function field(label: string, name: string, value?: FieldValue, opts?: FieldOptions): FieldLabel<HTMLInputElement>;
export function field(label: string, name: string, value: FieldValue = "", opts: FieldOptions = {}) {
  const wrap = el("label", label);
  const control = el(opts.choices ? "select" : opts.multiline ? "textarea" : "input") as HTMLInputElement & HTMLTextAreaElement;
  if (opts.choices) control.replaceChildren(...opts.choices.map(([key, text], index) => {
    // The thread picker only supplies excerpts for recent messages.
    if (name === "eventIndex" && /^Event \d+/.test(text)) {
      text = text.replace(/^Event \d+ · /, "").replace(/^Event \d+$/, "Earlier message " + (index + 1));
    }
    return new Option(text, key);
  }));
  else if (opts.multiline) control.rows = opts.rows ?? 3;
  else control.type = opts.type ?? "text";
  control.name = name;
  if (opts.type === "checkbox") control.checked = Boolean(value);
  else control.value = value as string;
  control.required = opts.required ?? false;
  control.placeholder = opts.placeholder ?? "";
  control.autocomplete = "off";
  for (const attr of ["min", "max", "pattern", "title"] as const) {
    if (opts[attr] !== undefined) control.setAttribute(attr, opts[attr] as string);
  }
  wrap.append(control);
  return wrap;
}

export function choices(select: HTMLSelectElement, values: readonly ChoiceOption[], preferred?: string | null) {
  select.replaceChildren(...values.map(([id, label]) => new Option(label, id)));
  if (values.some(([id]) => id === preferred)) select.value = preferred!;
}

// ---- Text and matches -----------------------------------------------------------

export function pretty(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

export async function copyText(value: string) {
  if (window.penguinDesktop?.copyCode) await window.penguinDesktop.copyCode(value);
  else await navigator.clipboard.writeText(value);
}

// Rank exact and prefix matches before substrings, then loose subsequences.
// Keep the original order for ties (including the workspace server's ranking).
export function rankedMatches<T>(items: T[], query: string, labels: (item: T) => Array<string | undefined>): T[] {
  if (!query) return items;
  function score(value: string | undefined) {
    const text = value?.toLowerCase() ?? "";
    if (text === query) return 0;
    if (text.startsWith(query)) return 1;
    if (text.includes(query)) return 2;
    let offset = 0;
    for (const char of query) {
      offset = text.indexOf(char, offset) + 1;
      if (!offset) return Infinity;
    }
    return 3 + offset / (offset + 1);
  }
  return items.map(item => ({ item, rank: Math.min(...labels(item).map(score)) }))
    .filter(match => Number.isFinite(match.rank)).sort((a, b) => a.rank - b.rank).map(match => match.item);
}

export function highlightMatch(value: string, query: string) {
  const node = el("span");
  const text = value.toLowerCase();
  const start = text.indexOf(query);
  if (!query) node.textContent = value;
  else if (start >= 0) node.append(value.slice(0, start), el("mark", value.slice(start, start + query.length)), value.slice(start + query.length));
  else {
    let offset = 0;
    for (const char of query) {
      const index = text.indexOf(char, offset);
      if (index < 0) {
        node.textContent = value;
        return node;
      }
      node.append(value.slice(offset, index), el("mark", value.slice(index, index + char.length)));
      offset = index + char.length;
    }
    node.append(value.slice(offset));
  }
  return node;
}

// ---- Plugin icons ---------------------------------------------------------------

interface PluginIconDeps extends Pick<AppContext, "request"> {
  /** The only image addresses that are loaded. */
  pluginIconPattern: RegExp;
  showBlobImage(image: HTMLImageElement, blob: Blob): void;
}

export function mountPluginIcons({ pluginIconPattern, request, showBlobImage }: PluginIconDeps) {
  const pendingIcons = new Map<string, Promise<Blob>>();

  function prependPluginIcon(parent: Element, url: string | undefined, cls: string, fallback = "plugin") {
    if (typeof url !== "string" || !pluginIconPattern.test(url)) return;
    const image = el("img", undefined, cls);
    image.alt = "";
    if (fallback === "skills") image.classList.add("skill-art");
    image.onerror = () => {
      const replacement = icon(fallback);
      replacement.classList.add(cls);
      image.replaceWith(replacement);
    };
    parent.prepend(image);
    if (url.startsWith("/plugin-logos/")) {
      image.src = url;
      return;
    }
    // Protected icons need the desktop request header. Share simultaneous reads
    // (e.g. helpers with a common logo) and revoke each blob URL after decoding.
    if (!pendingIcons.has(url)) {
      pendingIcons.set(url, request(url, "GET", undefined, true).then(response => response.blob())
        .finally(() => pendingIcons.delete(url)));
    }
    pendingIcons.get(url)!.then(blob => {
      if (image.isConnected) showBlobImage(image, blob);
    }, image.onerror);
  }

  return prependPluginIcon;
}

// ---- Dialog ---------------------------------------------------------------------

interface DialogDeps extends Pick<AppContext, "state" | "notice" | "activeProject"> {
  /** Remembers the focused row of a list. The result focuses that row again after a redraw. */
  rowFocus(list: HTMLElement, attribute: string): () => void;
}

/** `returnFocus` handles the `close` event of the dialog. app.ts attaches it. */
export function mountDialogs({ state, notice, activeProject, rowFocus }: DialogDeps) {
  let dialogReturn: { control: HTMLElement; view: ViewName; restore(): void } | null | undefined;

  function returnFocus() {
    if ($("dialog").open || !dialogReturn) return;
    const { control, restore, view } = dialogReturn;
    dialogReturn = null;
    if (state.view !== view || document.activeElement !== document.body) return;
    if (control.isConnected) control.focus({ preventScroll: true });
    else restore();
  }

  function modal(title: string, action: string, submit: (form: FormData, submitter: HTMLElement | null) => unknown,
    fields: ReadonlyArray<Node | string> = [], description?: string, closedBy: ClosedBy = "closerequest") {
    if (!$("dialog").open) {
      const control = (document.activeElement ?? document.body) as HTMLElement;
      const attr = ["data-session-id", "data-skill", "data-provider-id", "data-server", "data-event-index", "data-plugin"]
        .find(name => control.closest("[" + name + "]"));
      dialogReturn = { control, view: state.view, restore: attr ? rowFocus(document.body, attr) : () => {} };
    }
    const form = $("dialog-form");
    $("dialog").closedBy = closedBy;
    $("dialog-title").textContent = title;
    $("confirm").disabled = false;
    $("confirm").textContent = action;
    $("confirm").classList.remove("thread-delete");
    $("cancel").hidden = false;
    $("dialog-error").hidden = true;
    $("dialog-body").replaceChildren(...fields);
    if (description) $("dialog-body").prepend(el("p", description, "muted"));
    form.onsubmit = async (event) => {
      event.preventDefault();
      if ($("confirm").disabled) return;
      $("confirm").disabled = true;
      $("dialog-error").hidden = true;
      $("dialog-x").disabled = $("cancel").disabled = true;
      try {
        if (await submit(new FormData(form), event.submitter) !== false) $("dialog").close();
      } catch (error) {
        // A dialog closed before the server refused must not hide the reason.
        if (!$("dialog").open) return notice((error as Error).message);
        $("dialog-error").textContent = (error as Error).message;
        $("dialog-error").hidden = false;
      } finally {
        $("confirm").disabled = $("dialog-x").disabled = $("cancel").disabled = false;
      }
    };
    if ($("dialog").open) $("dialog-title").focus();
    else $("dialog").showModal();
  }

  function browsePath(input: HTMLInputElement, choices: ReadonlyArray<readonly [kind: SourceKind, label: string]>): HTMLElement[] {
    const pick = window.penguinDesktop?.chooseSources;
    if (!pick) return [];
    const controls = el("div", undefined, "source-controls");
    for (const [kind, label] of choices) {
      controls.append(button(label, async () => {
        try {
          const [path] = await pick(kind, false, activeProject()?.workspace as string | undefined) ?? [];
          if (path && input.isConnected) {
            input.value = path;
            input.focus();
          }
        } catch (error) {
          $("dialog-error").textContent = (error as Error).message;
          $("dialog-error").hidden = false;
        }
      }));
    }
    return [controls];
  }

  return { modal, browsePath, returnFocus };
}
