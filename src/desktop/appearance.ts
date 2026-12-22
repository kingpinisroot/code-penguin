import { convertThemeInput, THEME_INPUT_BYTES } from "./theme-convert.js";
import type { ThemeSummary } from "./catalog.js";
import { auditTheme, contrastRatio, hexToHsb, hsbToHex, normalizePalette, parseTheme, themeColors, type ThemeDefinition, type ThemePalette } from "./theme.js";

type ThemeColors = ReturnType<typeof themeColors>;
/** The resolved CSS colors, without the `scheme` keyword. */
type PaintedColors = Omit<ThemeColors, "scheme">;
type ColorRole = keyof PaintedColors;
type PaletteRole = keyof ThemePalette;
type Mode = "system" | "light" | "dark";
type Slot = ThemeDefinition["appearance"];
type Slots = Record<Slot, string>;

/** The saved look of the window. */
interface Look {
  theme: Mode;
  accent: Parameters<typeof themeColors>[1];
  systemColor: Parameters<typeof themeColors>[0];
  density: "normal" | "compact";
  palette: ThemePalette;
}
/** `appearance` of the bootstrap payload. Normal density and an empty palette are left out. */
type StoredLook = Omit<Look, "density" | "palette"> & Partial<Pick<Look, "density" | "palette">> & {
  activeThemeId?: string;
  activeTheme?: ThemeDefinition;
};

interface RequestFailure extends Error { status?: number }
type ById = <T extends HTMLElement = HTMLElement>(id: string) => T;
type CreateElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
type CreateButton = (label: string, action: (event: MouseEvent) => unknown, className?: string) => HTMLButtonElement;
type SendRequest = <T = unknown>(path: string, method?: string, data?: unknown) => Promise<T>;
/** A label that wraps one control. The caller names the control its options produce. */
type CreateField = <T extends HTMLElement = HTMLInputElement>(label: string, name: string, value?: string,
  options?: { multiline?: boolean; rows?: number; required?: boolean; placeholder?: string }) => HTMLLabelElement & { readonly lastElementChild: T };
type SaveState = "dirty" | "pending" | "saving" | "saved";
type Retry = () => unknown;

interface AppearanceState { boot?: { native: boolean; appearance: StoredLook } | null }
interface AppearanceUi {
  el: CreateElement;
  button: CreateButton;
  icon: (name: string) => SVGSVGElement;
  statePanel: (state: "loading" | "empty" | "error", title: string, text: string, actionLabel?: string, onAction?: () => void) => HTMLElement;
  modal: (title: string, action: string, submit: (form: FormData, submitter: HTMLElement | null) => unknown, fields?: Node[],
    description?: string) => void;
  field: CreateField;
  notice: (message: string, severity?: "error" | "warning" | "info" | "success") => void;
  copy: (text: string) => Promise<unknown>;
  menu: (owner: HTMLElement, title: string, children: Node[]) => void;
  action: (text: string, symbol: string, run: () => unknown) => HTMLButtonElement;
  linkActions: (settingId: string) => HTMLElement[];
}
interface AppearanceDeps {
  $: ById;
  state: AppearanceState;
  request: SendRequest;
  ui: AppearanceUi;
  /** `id` names the form that changed, "appearance" when it is left out. */
  onState?: (value: SaveState, id?: string, retry?: Retry) => void;
}

interface ThemeShelfDeps extends Omit<AppearanceDeps, "onState"> {
  onState: (value: SaveState, retry?: Retry) => void;
  /** Undefined until the first settings arrive. */
  saved: () => Look | undefined;
  repaint: () => void;
  setMode: (mode: Mode) => Promise<boolean>;
}
interface ThemeShelf {
  themeFor: (appearance: Look) => ThemeDefinition | null;
  render: () => void;
  sync: () => void;
  load: () => Promise<void>;
  start: (theme?: ThemeDefinition) => void;
  applied: (id: string) => Promise<void>;
  reset: () => Promise<void>;
  choose: (id: string, options?: { useNow?: boolean }) => void;
  currentName: () => string | undefined;
  reveal: (anchor: string) => void;
  entities: (open: (id: string) => unknown) => { title: string; section: string; terms: string; tags: string[]; run: () => unknown }[];
}

/** `theme` is a radio group, the others are selects. */
interface AppearanceForm extends HTMLFormElement {
  readonly elements: HTMLFormControlsCollection & Record<Exclude<LookField, "theme">, HTMLSelectElement> & { readonly theme: RadioNodeList };
}
type LookField = typeof fields[number];
type Meter = ((ratio: number, required?: number) => void) & { node: HTMLElement };
interface ReportRow {
  color: ColorRole;
  role?: PaletteRole;
  row: HTMLElement;
  name: HTMLElement;
  swatch: HTMLElement;
  hex: HTMLElement;
  note: HTMLElement;
  meters: [other: ColorRole, update: Meter][];
}

const fields = ["theme", "accent", "systemColor", "density"] as const;
const roles: Record<PaletteRole, ColorRole> = { background: "canvas", surface: "surface", text: "text", accent: "accent" };
const systemDark = matchMedia("(prefers-color-scheme: dark)");

const slotOf = (appearance: Look): Slot =>
  (appearance.theme === "system" ? systemDark.matches : appearance.theme === "dark") ? "dark" : "light";
const resolve = (appearance: Look, theme: ThemeDefinition | null): ThemeColors =>
  themeColors(appearance.systemColor, appearance.accent, slotOf(appearance) === "dark", appearance.palette, theme);

function paint(node: HTMLElement, { scheme, ...colors }: ThemeColors): PaintedColors {
  node.style.colorScheme = scheme;
  for (const [role, color] of Object.entries(colors)) node.style.setProperty("--" + role, color);
  return colors;
}

function apply(node: HTMLElement, appearance: Look, theme: ThemeDefinition | null): PaintedColors {
  for (const key of fields) node.dataset[key] = appearance[key];
  return paint(node, resolve(appearance, theme));
}

const level = (ratio: number) => ratio >= 7 ? "AAA" : ratio >= 4.5 ? "AA" : ratio >= 3 ? "AA large" : "Low";
// Round down, so a pair never looks like it passes when it does not.
const ratioText = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(ratio >= 10 ? 1 : 2) + ":1";

/** Every role the contrast report covers: [group, label, color, measured against, editable palette role]. */
const reportRoles: [group: string, label: string, color: ColorRole, against: ColorRole[], role?: PaletteRole][] = [
  ["Core", "Background", "canvas", ["text"], "background"],
  ["Core", "Surface", "surface", ["text"], "surface"],
  ["Core", "Text", "text", ["canvas", "surface"], "text"],
  ["Core", "Accent", "accent", ["canvas", "surface"], "accent"],
  ["Core", "Muted text", "text-muted", ["canvas", "surface"]],
  ["Core", "Text on accent", "accent-ink", ["accent"]],
  ["Lines", "Control border", "border-control", ["canvas", "surface"]],
  ["Status", "Success", "success", ["canvas", "surface"]],
  ["Status", "Warning", "warning", ["canvas", "surface"]],
  ["Status", "Danger", "danger", ["canvas", "surface"]],
  ["Syntax", "Keyword", "syntax-keyword", ["canvas", "surface"]],
  ["Syntax", "Function", "syntax-function", ["canvas", "surface"]],
  ["Syntax", "Identifier", "syntax-identifier", ["canvas", "surface"]],
];
const roleNames: Partial<Record<ColorRole, string>> = { canvas: "background", surface: "surface", text: "text", accent: "accent" };

function meter(el: CreateElement, caption: string): Meter {
  const node = el("span", undefined, "contrast-meter");
  const bar = el("i");
  bar.ariaHidden = "true";
  const value = el("span");
  node.append(el("small", caption), bar, value);
  const update = (ratio: number, required = 4.5) => {
    // Logarithmic, because perceived contrast is: 21:1 fills the bar, 1:1 empties it.
    bar.style.setProperty("--fill", Math.round(Math.log(ratio) / Math.log(21) * 100) + "%");
    node.dataset.pass = String(ratio >= required);
    value.textContent = ratioText(ratio) + " " + (required === 3 && ratio >= 3 ? "OK" : level(ratio));
  };
  return Object.assign(update, { node });
}

/** The contrast of each resolved role, updated in place while colors change. */
function mountReport(host: HTMLElement, { el, button }: Pick<AppearanceUi, "el" | "button">, edit: (role: PaletteRole) => void) {
  const rows: ReportRow[] = [];
  const groups = new Map<string, HTMLElement>();
  for (const [group, label, color, against, role] of reportRoles) {
    if (!groups.has(group)) {
      const section = el("div", undefined, "role-group");
      section.append(el("h4", group));
      groups.set(group, section);
      host.append(section);
    }
    const row = el("div", undefined, "role-row");
    const name = role ? button(label, () => edit(role), "role-name") : el("span", label, "role-name");
    if (role) {
      name.title = "Edit " + label.toLowerCase();
      row.dataset.role = role;
    }
    const swatch = el("i", undefined, "role-swatch");
    swatch.ariaHidden = "true";
    name.prepend(swatch);
    const hex = el("code");
    const note = el("small", "", "role-note");
    const meters = against.map((other): [ColorRole, Meter] => [other, meter(el, color === "canvas" || color === "surface" ? "Text on it" : "On " + (roleNames[other] ?? other))]);
    row.append(name, hex, ...meters.map(([, update]) => update.node), note);
    groups.get(group)!.append(row);
    rows.push({ color, role, row, name, swatch, hex, note, meters });
  }
  return (colors: PaintedColors, { palette, theme, selected }: { palette: ThemePalette; theme: ThemeDefinition | null; selected: string }) => {
    for (const { color, role, row, name, swatch, hex, note, meters } of rows) {
      swatch.style.backgroundColor = colors[color];
      hex.textContent = colors[color];
      for (const [other, update] of meters) update(contrastRatio(colors[color], colors[other]), color === "border-control" ? 3 : 4.5);
      const wanted = role ? palette[role] ?? theme?.seeds[role] : (theme?.overrides as Partial<Record<ColorRole, string>> | undefined)?.[color];
      note.textContent = [role && palette[role] ? "Custom" : "", wanted && wanted !== colors[color] ? "Adjusted from " + wanted : ""].filter(Boolean).join(" · ");
      if (role) {
        name.setAttribute("aria-pressed", String(role === selected));
        row.toggleAttribute("data-custom", Boolean(palette[role]));
      }
    }
  };
}

export function mountAppearance({ $, state, request, ui, onState = () => {} }: AppearanceDeps) {
  const form = $<AppearanceForm>("appearance");
  const status = $("appearance-status");
  const hex = $<HTMLInputElement>("palette-hex");
  const role = $<HTMLSelectElement & { value: PaletteRole }>("palette-role");
  const picker = $<HTMLInputElement>("palette-color");
  const hsb = ["palette-hue", "palette-saturation", "palette-brightness"].map($<HTMLInputElement>);
  // Keep incomplete edits out of the saved overrides, including across role and project changes.
  const partialHex = new Map<PaletteRole, string>();
  const hexError = "Enter a six-digit HEX color, e.g. #71e1f7.";
  let palette: ThemePalette = {};
  let saved: Look | undefined, pending: Look | null | undefined, timer: ReturnType<typeof setTimeout> | undefined, saving = false, writing = Promise.resolve();
  const report = mountReport($("role-meters"), ui, key => {
    role.value = key;
    preview();
    hex.focus();
  });
  // The saved look of the whole window: presets, then the theme in use, then custom colors.
  const paintApp = () => apply(document.documentElement, saved!, shelf.themeFor(saved!));
  const shelf: ThemeShelf = mountThemeShelf({ $, state, request, ui, onState: (value, retry) => onState(value, "theme-shelf", retry),
    saved: () => saved,
    repaint() { paintApp(); preview(); },
    /** Saved through the form, like a click on the mode itself. */
    async setMode(mode) {
      form.elements.theme.value = mode;
      changed();
      await flush();
      return saved!.theme === mode;
    },
  });

  function draft(): Look {
    return { ...(Object.fromEntries(new FormData(form)) as Omit<Look, "palette">), palette: { ...palette } };
  }

  function preview(source?: EventTarget | null) {
    const look = draft();
    const theme = shelf.themeFor(look);
    const colors = apply($("appearance-preview"), look, theme);
    const color = palette[role.value] ?? colors[roles[role.value]];
    if (source !== hex) hex.value = partialHex.get(role.value) ?? palette[role.value] ?? "";
    hex.placeholder = color;
    hex.setCustomValidity(partialHex.has(role.value) ? hexError : "");
    $("theme-override").hidden = !palette.background;
    for (const option of form.elements.theme) {
      if (palette.background) option.setAttribute("aria-describedby", "theme-override");
      else option.removeAttribute("aria-describedby");
    }
    picker.value = color;
    // The input turns the number into its text.
    if (!hsb.includes(source as HTMLInputElement)) hexToHsb(color).forEach((value, i) => { hsb[i].value = value as unknown as string; });
    showError();
    const text = contrastRatio(colors.text, colors.canvas).toFixed(2);
    const action = contrastRatio(colors.ink, colors.accent).toFixed(2);
    const adjusted = (Object.keys(palette) as PaletteRole[]).some(key => colors[roles[key]] !== palette[key]);
    $("palette-contrast").textContent = "Text " + text + ":1 · Button " + action + ":1" +
      (adjusted ? " · Colors adjusted for readability" : "");
    report(colors, { palette, theme, selected: role.value });
    $<HTMLButtonElement>("palette-reset-all").disabled = !Object.keys(palette).length && !partialHex.size;
    $("preset-note").hidden = !theme;
    if (theme) $("preset-note").textContent = theme.name + " sets the accent and neutral colors. These presets apply while no theme is selected.";
  }

  function showError() {
    const message = hex.validationMessage || (hsb.some(input => !input.validity.valid) ? "Enter HSB values in range." : "");
    if ($("palette-error").textContent !== message) $("palette-error").textContent = message;
  }

  function announce(message: string) {
    status.textContent = message;
    $("appearance-announcement").textContent = message;
  }

  function restore() {
    for (const key of fields) form.elements[key].value = saved![key];
    palette = { ...saved!.palette };
    paintApp();
    preview();
    shelf.render();
  }

  // An incomplete color is not saved, so it counts as an unsaved edit.
  const settle = () => onState(partialHex.size ? "dirty" : "saved");

  // Serialize writes. Edits made during a request replace only its queued successor.
  function flush() {
    clearTimeout(timer);
    if (!saving && pending) writing = write();
    return writing;
  }
  async function write() {
    const next = pending!;
    pending = null;
    saving = true;
    try {
      await request("/api/preferences", "PUT", { ...next, kind: "appearance" });
      saved = state.boot!.appearance = next;
      paintApp();
      // A new mode can call for the theme in the other slot.
      shelf.render();
      shelf.sync();
      if (!pending) {
        announce("Saved");
        settle();
      }
    } catch (error) {
      if (!pending) {
        restore();
        announce("Not saved. " + (error as Error).message);
        // The last saved appearance is active again, so nothing is left to retry.
        settle();
      }
    } finally {
      saving = false;
      if (pending) void flush();
    }
  }

  function changed(source?: EventTarget | null) {
    preview(source);
    if (!state.boot?.native) return;
    pending = draft();
    if (status.textContent !== "Saving…") status.textContent = "Saving…";
    onState("pending");
    clearTimeout(timer);
    timer = setTimeout(flush, 300);
  }

  form.oninput = ({ target }) => {
    const key = role.value;
    if (target === role) return preview();
    if (target === hex) {
      const value = hex.value.trim().toLowerCase();
      if (value && !/^#[0-9a-f]{6}$/.test(value)) {
        partialHex.set(key, hex.value);
        hex.setCustomValidity(hexError);
        if (state.boot?.native && !pending && !saving) onState("dirty");
        return showError();
      }
      partialHex.delete(key);
      if (value) palette[key] = value;
      else delete palette[key];
    } else if (target === picker) {
      partialHex.delete(key);
      palette[key] = picker.value;
    } else if (hsb.includes(target as HTMLInputElement)) {
      if (hsb.some(input => !input.validity.valid)) return showError();
      partialHex.delete(key);
      palette[key] = hsbToHex(...(hsb.map(input => input.valueAsNumber) as [number, number, number]));
    }
    changed(target);
  };
  $("palette-reset").onclick = () => {
    partialHex.delete(role.value);
    delete palette[role.value];
    changed();
  };
  $("palette-reset-all").onclick = () => render.resetPalette();
  form.onsubmit = event => { event.preventDefault(); void flush(); };
  systemDark.onchange = () => {
    if (!saved) return;
    paintApp();
    preview();
    shelf.sync();
  };
  // Closing the window must not lose the edit the timer still holds.
  addEventListener("beforeunload", () => void flush());
  function render(appearance: StoredLook) {
    if (pending || saving) return;
    const { activeTheme, activeThemeId, ...look } = appearance;
    saved = { density: "normal", ...look, palette: normalizePalette(look.palette) };
    shelf.start(activeTheme);
    restore();
    if (!state.boot!.native) status.textContent = "Preview only · Save in the desktop app";
  }
  /** Drop edits that were not sent yet and wait for a write that was. The next render shows the stored values. */
  render.cancel = async () => {
    const drop = () => { clearTimeout(timer); pending = null; partialHex.clear(); };
    drop();
    await writing;
    drop();
    status.textContent = "Saves automatically";
    onState("saved");
  };
  render.paletteChanged = () => Object.keys(palette).length > 0;
  render.resetPalette = () => {
    partialHex.clear();
    palette = {};
    changed();
  };
  render.themes = shelf;
  return render;
}

// ---- Theme shelf -------------------------------------------------------------
const slotNames = ["light", "dark"] as const;
const slotKey = "penguin.themeSlots";
const presetName = "Preset colors";
const shelfFilters = [["all", "All"], ["light", "Light"], ["dark", "Dark"], ["contrast", "High contrast"], ["installed", "Installed"]] as const;
const title = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const asTheme = (input: ThemeDefinition) => parseTheme(Object.fromEntries((["id", "name", "appearance", "author", "seeds", "overrides"] as const)
  .filter(key => input?.[key] !== undefined).map(key => [key, input[key]])));
const themeJson = (theme: ThemeDefinition) => JSON.stringify(theme, null, 2) + "\n";

/** A small app drawn with a theme's own colors: sidebar, message, code, diff, status and composer. */
function themeScene(el: CreateElement, colors: ThemeColors, large = false) {
  const scene = el("div", undefined, "theme-scene");
  scene.ariaHidden = "true";
  if (large) scene.dataset.size = "large";
  else scene.classList.add("theme-mini");
  const part = (cls: string, ...children: (Node | string)[]) => {
    const node = el("div", undefined, cls);
    node.append(...children);
    return node;
  };
  const word = (text: string, cls?: string) => el("span", text, cls);
  const rail = part("scene-rail", el("b", "Chats"), el("i", "Parser cleanup", "scene-active"), el("i", "Release notes"), el("i", "Flaky test"));
  const code = part("scene-code",
    part("", word("const", "scene-keyword"), " cache = ", word("build", "scene-function"), "(", word("\"tokens\"", "scene-string"), ");"),
    part("scene-del", "- parse(all);"), part("scene-add", "+ parse(changed);"));
  const head = part("scene-head", el("b", "Parser cleanup"), word("Ready", "scene-chip"));
  const composer = part("scene-composer", word("Ask Code Penguin…"), el("b", "Send"));
  scene.append(rail, part("scene-main", head, word("Only parse changed files", "scene-prompt"),
    el("p", "Done. The parser now skips cached files."), code, composer));
  paint(scene, colors);
  return scene;
}

/**
 * The gallery, the light and dark slots and import/export. One theme has one
 * appearance, so the mode picks the slot and the slot picks the theme. The
 * server stores the theme in use; an empty slot shows the preset colors.
 */
function mountThemeShelf({ $, state, request, ui, onState, saved, repaint, setMode }: ThemeShelfDeps): ThemeShelf {
  const { el, button, icon, statePanel, modal, field, copy, notice, menu, action, linkActions } = ui;
  const shelf = $("theme-shelf");
  const grid = $("theme-grid");
  const search = $<HTMLInputElement>("theme-search");
  const status = $("theme-status");
  const hint = shelf.querySelector<HTMLElement>("[data-save-status]")!;
  const selects = { light: $<HTMLSelectElement>("light-theme"), dark: $<HTMLSelectElement>("dark-theme") };
  // Never holds a null key, but the ID to look up can be null.
  const definitions = new Map<string | null, ThemeDefinition>();
  let entries: ThemeSummary[] = [], phase: "idle" | "loading" | "ready" | "missing" | "failed" = "idle", failure = "",
    filter: typeof shelfFilters[number][0] = "all", hovered: string | null = null, undo: { slots: Slots; mode: Mode } | null = null, wantedCard = "";
  let slots: Slots = { light: "", dark: "" }, confirmed = slots, active: string | null = null;
  let generation = 0, writing: Promise<void> | null = null, restored = false;

  const themeFor = (appearance: Look) => definitions.get(slots[slotOf(appearance)]) ?? null;
  const current = () => saved() ? themeFor(saved()!) : null;
  const native = () => Boolean(state.boot?.native);
  const colorsOf = (theme: ThemeDefinition) => themeColors("penguin", "green", theme.appearance === "dark", {}, theme);

  function say(message: string, stateName = "") {
    status.textContent = message;
    status.dataset.state = stateName;
  }

  // The slot that is not in use is remembered here; the server knows only the theme in use.
  function remembered(): Slots {
    try {
      const stored: Partial<Record<Slot, unknown>> | null = JSON.parse(localStorage.getItem(slotKey) ?? "{}");
      return Object.fromEntries(slotNames.map(slot => [slot, typeof stored?.[slot] === "string" ? stored[slot] : ""])) as Slots;
    } catch { return { light: "", dark: "" }; }
  }
  function remember() {
    confirmed = slots;
    try { localStorage.setItem(slotKey, JSON.stringify(slots)); } catch { /* Private window. */ }
  }

  // ---- Data --------------------------------------------------------------------
  async function load() {
    const own = ++generation;
    if (!entries.length) { phase = "loading"; render(); }
    try {
      const data = await request<{ themes: ThemeSummary[]; activeThemeId: string | null }>("/api/themes");
      if (own !== generation) return;
      const parsed = data.themes.map((entry): [string, ThemeDefinition] => [entry.id, asTheme(entry)]);
      definitions.clear();
      for (const [id, theme] of parsed) definitions.set(id, theme);
      entries = data.themes;
      phase = "ready";
      // A write that is still running knows better than this answer.
      if (!writing) adopt(data.activeThemeId);
    } catch (error) {
      if (own !== generation) return;
      phase = (error as RequestFailure).status === 404 ? "missing" : "failed";
      failure = (error as Error).message;
    }
    repaint();
    render();
    if (wantedCard) focusCard(wantedCard);
  }

  /** Take over the theme the server names. It belongs to the slot of its own appearance. */
  function adopt(id: string | null) {
    const next = restored ? { ...slots } : remembered();
    restored = true;
    active = id;
    if (definitions.has(id)) next[definitions.get(id)!.appearance] = id!;
    else next[slotOf(saved()!)] = "";
    // The first paint knows only the theme in use, so the other slot is checked once the list is here.
    if (phase === "ready") for (const slot of slotNames) if (definitions.get(next[slot])?.appearance !== slot) next[slot] = "";
    slots = next;
    if (phase === "ready") remember();
  }

  /** The server keeps one theme. With an empty slot in use, leave it the theme of the other slot, so that choice survives a restart. */
  const wanted = () => current()?.id ?? (active && Object.values(slots).includes(active) ? active : null);

  // Write the theme in use. Choices made during a request replace only its successor.
  function sync() {
    if (phase !== "ready" || !native() || writing) return;
    if (wanted() === active) return remember();
    writing = write().finally(() => { writing = null; });
  }
  async function write() {
    onState("saving");
    hint.textContent = "Saving…";
    hint.dataset.state = "saving";
    try {
      for (let id = wanted(); id !== active; id = wanted()) {
        await request("/api/themes/apply", "POST", { id });
        active = id;
      }
      remember();
      hint.textContent = "Saved";
      hint.dataset.state = "saved";
    } catch (error) {
      // Like the other appearance settings: show what is stored again, so nothing is left to retry.
      slots = confirmed;
      undo = null;
      repaint();
      hint.textContent = "Not saved";
      hint.dataset.state = "failed";
      say("The theme was not applied. " + (error as Error).message, "failed");
    }
    onState("saved");
    render();
  }

  // ---- Choosing ------------------------------------------------------------------
  function crossfade(update: () => void) {
    if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches ||
        document.documentElement.dataset.motion === "reduced") return update();
    const transition = document.startViewTransition(update);
    // Both reject when the window is hidden or a newer transition starts. The update ran either way.
    for (const step of [transition.ready, transition.finished]) step.catch(() => {});
  }
  function commit(next: Slots, message: string) {
    const before = current()?.id;
    slots = next;
    hovered = null;
    const show = () => { repaint(); render(); };
    if (current()?.id === before) show();
    else crossfade(show);
    say(message);
    sync();
  }
  const readOnly = () => {
    if (native()) return false;
    say("Preview only. Themes are saved in the desktop app.");
    return true;
  };

  function choose(id: string, { useNow = false }: { useNow?: boolean } = {}) {
    const theme = definitions.get(id);
    if (!theme || readOnly()) return;
    const slot = slotOf(saved()!);
    const custom = Object.keys(saved()!.palette).length ? " Your custom colors still override parts of it." : "";
    if (slots[theme.appearance] === id && slot === theme.appearance) return say(theme.name + " is already in use." + custom);
    undo = { slots, mode: saved()!.theme };
    const next = { ...slots, [theme.appearance]: id };
    if (slot === theme.appearance) return commit(next, theme.name + " is now your " + slot + " theme." + custom);
    if (!useNow && saved()!.theme === "system") return commit(next, theme.name + " is set for " + theme.appearance + " mode. Your system uses " + slot + " mode right now.");
    commit(next, "Switching to " + theme.appearance + " mode…");
    void setMode(theme.appearance).then(done => {
      if (done) say("Switched to " + theme.appearance + " mode with " + theme.name + "." + custom);
      else say("Could not switch to " + theme.appearance + " mode. " + theme.name + " is set for it.", "failed");
    });
  }

  function revert() {
    if (!undo) return;
    const { slots: previous, mode } = undo;
    undo = null;
    // The button disappears with the last choice.
    if (document.activeElement === $("theme-revert")) search.focus({ preventScroll: true });
    commit(previous, "Reverted to the previous theme.");
    if (mode !== saved()!.theme) void setMode(mode);
  }

  for (const slot of slotNames) selects[slot].onchange = () => {
    if (readOnly()) return render();
    const id = selects[slot].value;
    undo = { slots, mode: saved()!.theme };
    commit({ ...slots, [slot]: id }, (definitions.get(id)?.name ?? presetName) + (slotOf(saved()!) === slot ? " is in use." : " is set for " + slot + " mode."));
  };

  // ---- Import, export and removal ------------------------------------------------
  function importTheme() {
    const source = field<HTMLTextAreaElement>("Theme JSON", "theme", "", { multiline: true, rows: 5, required: true, placeholder: "Paste a theme here" });
    const input = source.lastElementChild;
    input.spellcheck = false;
    const picker = el("div");
    const file = el("input");
    file.type = "file";
    file.accept = ".json,application/json";
    file.hidden = true;
    picker.append(button("Choose JSON file…", () => file.click()), file);
    const result = el("div", undefined, "theme-import-result");
    result.setAttribute("role", "status");
    const dialog = $<HTMLDialogElement>("dialog");
    const add = el("button", "Add");
    add.type = "submit";
    const use = $<HTMLButtonElement>("confirm");
    let revision = 0;
    const reset = (message?: string) => {
      revision++;
      add.disabled = use.disabled = true;
      $("dialog-error").hidden = true;
      result.replaceChildren();
      if (message) result.append(el("p", message, "theme-import-error"));
      repaint();
    };
    function check() {
      if (!input.value.trim()) return reset();
      let converted;
      try { converted = convertThemeInput(input.value); }
      catch (error) { return reset((error as Error).message); }
      revision++;
      $("dialog-error").hidden = true;
      const { themes, format, notes } = converted;
      const facts = el("div", undefined, "theme-import-facts");
      const name = el("strong");
      const contrast = el("span", undefined, "muted");
      const sample = el("div", undefined, "theme-import-sample");
      const details = el("div", undefined, "theme-import-details");
      details.append(el("span", format === "t3" ? "T3 Code theme" : "Penguin theme", "theme-import-format"), name, contrast);
      facts.append(sample, details);
      result.replaceChildren(facts);
      function preview(theme: ThemeDefinition) {
        apply(document.documentElement, { ...saved()!, theme: theme.appearance }, theme);
        sample.replaceChildren(themeScene(el, colorsOf(theme)));
        name.textContent = theme.name;
        contrast.textContent = title(theme.appearance) + " · " + badgeText(theme);
      }
      const initial = themes.find(theme => theme.appearance === slotOf(saved()!)) ?? themes[0];
      preview(initial);
      if (themes.length > 1) {
        const variant = el("select");
        variant.ariaLabel = "Preview variant";
        for (const theme of themes) variant.add(new Option(title(theme.appearance), theme.id));
        variant.value = initial.id;
        variant.onchange = () => preview(themes[variant.selectedIndex]);
        facts.append(variant);
      }
      if (notes.length) {
        const list = el("ul", undefined, "muted");
        const visible = notes.filter(note => note.startsWith("Custom CSS") || note.includes("was imported as a second theme"));
        for (const note of notes) {
          if (visible.length >= 5) break;
          if (!visible.includes(note)) visible.push(note);
        }
        for (const note of visible) {
          list.append(el("li", note.replace("was imported as a second theme", "will be added as a second theme")));
        }
        if (notes.length > 5) list.append(el("li", "Plus " + (notes.length - 5) + " more notes."));
        result.append(list);
      }
      const duplicate = themes.find(theme => definitions.has(theme.id));
      if (duplicate) result.append(el("p", "A theme with the ID “" + duplicate.id + "” is already installed. Change the ID to keep both.", "theme-import-error"));
      add.disabled = use.disabled = Boolean(duplicate);
    }
    input.oninput = check;
    async function readFile(chosen: File | undefined) {
      if (!chosen || input.disabled) return;
      input.value = "";
      if (chosen.size > THEME_INPUT_BYTES) return reset("This file is too large. The limit is 256 KiB.");
      reset();
      const own = revision;
      try {
        const text = await chosen.text();
        if (own !== revision || !dialog.open) return;
        input.value = text;
        check();
      } catch {
        if (own === revision) reset("Could not read this file.");
      }
    }
    file.onchange = () => {
      void readFile(file.files![0]);
      file.value = "";
    };
    const events = new AbortController();
    dialog.addEventListener("dragover", event => event.preventDefault(), { signal: events.signal });
    dialog.addEventListener("drop", event => {
      event.preventDefault();
      if (input.disabled) return;
      if (event.dataTransfer!.files.length) return readFile(event.dataTransfer!.files[0]);
      input.value = event.dataTransfer!.getData("text/plain");
      check();
    }, { signal: events.signal });
    dialog.addEventListener("close", () => {
      revision++;
      events.abort();
      add.remove();
      use.disabled = false;
      repaint();
    }, { once: true });
    modal("Import theme", "Add and use", async (_, submitter) => {
      add.disabled = input.disabled = file.disabled = true;
      try {
        const { themes } = await request<{ themes: ThemeSummary[] }>("/api/themes/import", "POST", { data: input.value });
        const primary = themes.find(theme => theme.appearance === slotOf(saved()!)) ?? themes[0];
        filter = "all";
        search.value = "";
        wantedCard = primary.id;
        await load();
        if (phase !== "ready") return say("Imported. Reload the shelf to see your themes.", "failed");
        if (submitter !== use) say(themes.map(theme => theme.name).join(" and ") + " imported.");
        else if (themes.length === 1) choose(primary.id, { useNow: true });
        else {
          undo = { slots, mode: saved()!.theme };
          commit(Object.fromEntries(themes.map(theme => [theme.appearance, theme.id])) as Slots, "Light and dark themes set. " + primary.name + " is in use.");
        }
      } finally {
        add.disabled = input.disabled = file.disabled = false;
      }
    }, [picker, source, result], "Paste Penguin or T3 Code theme JSON or drop a file here to preview its colors.");
    use.before(add);
    add.disabled = use.disabled = true;
    input.focus();
  }

  async function copyTheme(theme: ThemeDefinition) {
    try { await copy(themeJson(theme)); notice(theme.name + " copied as JSON.", "success"); }
    catch { notice("Could not copy the theme. Download the file instead.", "warning"); }
  }
  function downloadTheme(theme: ThemeDefinition) {
    const url = URL.createObjectURL(new Blob([themeJson(theme)], { type: "application/json" }));
    const link = el("a");
    link.href = url;
    link.download = theme.id + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  }
  /** What the window shows now as a theme of its own, with custom colors baked in. */
  function currentLook() {
    const theme = current();
    if (theme && !Object.keys(saved()!.palette).length) return theme;
    const { scheme, canvas, surface, text, accent } = resolve(saved()!, theme);
    return parseTheme({ id: "my-" + scheme + "-theme", name: "My " + scheme + " theme", appearance: scheme,
      seeds: { background: canvas, surface, text, accent } });
  }
  const exportActions = (theme: () => ThemeDefinition) => [
    action("Copy as JSON", "copy", () => void copyTheme(theme())),
    action("Download file", "download", () => downloadTheme(theme())),
  ];

  function remove(entry: ThemeSummary) {
    const inUse = entry.id === active;
    modal("Remove " + entry.name + "?", "Remove theme", async () => {
      // The theme in use cannot be deleted: return to the preset colors first.
      await writing;
      if (entry.id === active) {
        await request("/api/themes/apply", "POST", { id: null });
        active = null;
      }
      await request("/api/themes/" + encodeURIComponent(entry.id), "DELETE");
      slots = Object.fromEntries(slotNames.map(slot => [slot, slots[slot] === entry.id ? "" : slots[slot]])) as Slots;
      undo = null;
      remember();
      await load();
      say(entry.name + " was removed.");
    }, [], (inUse ? "Code Penguin switches back to its preset colors first. " : "")
      + "This deletes the theme file. Export it first if you want to keep it. A catalog theme can be added again from the catalog.");
  }
  function cardMenu(entry: ThemeSummary, owner: HTMLElement) {
    const theme = definitions.get(entry.id)!;
    const children: HTMLElement[] = [el("strong", entry.name), ...exportActions(() => theme)];
    if (!entry.builtin) {
      const item = action("Remove theme", "trash", () => remove(entry));
      item.disabled = !native();
      item.title = !native() ? "Available in the desktop app." : "";
      children.push(item);
    }
    menu(owner, "Options for " + entry.name, [...children, ...linkActions("interface.themes." + entry.id)]);
  }

  // ---- Drawing ---------------------------------------------------------------------
  function badgeText(theme: ThemeDefinition) {
    const { aa, adjusted } = auditTheme(theme);
    return !aa ? "Low contrast" : adjusted.length ? "AA, adjusted" : "AA";
  }
  const lowestText = (theme: ThemeDefinition) => {
    const colors = colorsOf(theme);
    return Math.min(...(["canvas", "surface"] as const).flatMap(layer => (["text", "text-muted"] as const).map(role => contrastRatio(colors[role], colors[layer]))));
  };

  function renderStage() {
    if (!saved()) return;
    const inUse = current();
    const theme = definitions.get(hovered) ?? inUse;
    const previewing = Boolean(hovered && theme && theme !== inUse);
    const custom = !previewing && Object.keys(saved()!.palette).length;
    const colors = previewing ? colorsOf(theme!) : resolve(saved()!, inUse);
    $("theme-stage").dataset.state = previewing ? "preview" : "current";
    $("theme-stage-scene").replaceChildren(themeScene(el, colors, true));
    const author = theme?.author ? "by " + theme.author : "";
    const meters = ([["Text", "text", "canvas"], ["Muted text", "text-muted", "canvas"], ["Accent", "accent", "canvas"], ["Button", "accent-ink", "accent"]] as const)
      .map(([caption, role, layer]) => {
        const update = meter(el, caption);
        update(contrastRatio(colors[role], colors[layer]));
        return update.node;
      });
    $("theme-stage-facts").replaceChildren(
      el("p", previewing ? "Preview" : "In use", "theme-eyebrow"),
      el("h3", theme?.name ?? presetName),
      el("p", [title(colors.scheme), author, custom ? "with your custom colors" : ""].filter(Boolean).join(" · "), "muted"),
      ...meters);
  }

  function preview(id: string | null) {
    if (hovered === id) return;
    hovered = id;
    renderStage();
  }

  function card(entry: ThemeSummary) {
    const theme = definitions.get(entry.id)!;
    const node = el("article", undefined, "theme-card");
    node.dataset.themeId = entry.id;
    node.dataset.settingId = "interface.themes." + entry.id;
    const inUse = current()?.id === entry.id;
    const inSlot = slots[entry.appearance] === entry.id;
    const use = button("", () => choose(entry.id), "theme-card-use");
    use.setAttribute("aria-pressed", String(inUse));
    const copyNode = el("span", undefined, "theme-card-copy");
    copyNode.append(el("strong", entry.name), el("small", title(entry.appearance) + (theme.author ? " · " + theme.author : "")));
    const marks = el("span", undefined, "theme-card-marks");
    if (inUse || inSlot) {
      const mark = el("span", inUse ? "In use" : title(entry.appearance) + " theme", "theme-mark");
      if (inUse) mark.prepend(icon("check"));
      marks.append(mark);
    }
    marks.append(el("span", badgeText(theme), "theme-badge"));
    if (!entry.builtin) marks.append(el("span", "Installed", "theme-badge"));
    use.append(themeScene(el, colorsOf(theme)));
    use.append(copyNode, marks);
    const options: HTMLButtonElement = button("", () => cardMenu(entry, options), "icon theme-card-menu");
    options.append(icon("kebab"));
    options.ariaLabel = options.title = "Options for " + entry.name;
    options.setAttribute("aria-haspopup", "dialog");
    node.append(use, options);
    return node;
  }

  function visible() {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    return entries.filter(entry => {
      const theme = definitions.get(entry.id)!;
      if (filter === "installed" ? entry.builtin : filter === "contrast" ? lowestText(theme) < 7 : filter !== "all" && entry.appearance !== filter) return false;
      const text = [entry.name, entry.id, entry.appearance, theme.author].filter(Boolean).join(" ").toLowerCase();
      return words.every(word => text.includes(word));
    });
  }

  function clearFilters() {
    search.value = "";
    filter = "all";
    render();
    search.focus();
  }

  function renderGrid() {
    const focusedCard = document.activeElement?.closest?.<HTMLElement>("#theme-grid .theme-card");
    const focusedPart = focusedCard && (document.activeElement!.matches(".theme-card-menu") ? ".theme-card-menu" : ".theme-card-use");
    const shown = visible();
    grid.ariaBusy = String(phase === "loading");
    grid.replaceChildren(...(phase === "idle" || phase === "loading" ? [statePanel("loading", "Loading themes…", "")]
      : phase === "missing" ? [statePanel("empty", "Themes are not available", "This version of the app has no theme library. The preset colors below still work.")]
      : phase === "failed" ? [statePanel("error", "Could not load themes", failure, "Retry", () => void load())]
      : shown.length ? shown.map(card)
      : filter === "installed" && !search.value.trim() ? [statePanel("empty", "No installed themes", "Import a theme file to add your own.", "Import theme…", importTheme)]
      : [statePanel("empty", "No matching themes", "Try another name or filter.", "Show all themes", clearFilters)]));
    if (focusedCard) grid.querySelector<HTMLElement>('[data-theme-id="' + focusedCard.dataset.themeId + '"] ' + focusedPart)?.focus({ preventScroll: true });
  }

  function renderFilters() {
    const host = $("theme-filters");
    const focused = host.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.themeFilter;
    host.replaceChildren(...shelfFilters.map(([value, label]) => {
      const chip = button(label, () => { filter = value; renderFilters(); renderGrid(); }, "filter-chip");
      chip.dataset.themeFilter = value;
      chip.dataset.settingId = "interface.theme-filter-" + value;
      chip.setAttribute("aria-pressed", String(value === filter));
      return chip;
    }));
    if (focused) host.querySelector<HTMLElement>('[data-theme-filter="' + focused + '"]')?.focus();
  }

  function render() {
    if (!saved()) return;
    const ready = phase === "ready";
    for (const slot of slotNames) {
      const options = entries.filter(entry => entry.appearance === slot);
      selects[slot].replaceChildren(new Option(presetName, ""), ...options.map(entry => new Option(entry.name, entry.id)));
      selects[slot].value = slots[slot];
      selects[slot].disabled = !ready || !native();
      selects[slot].closest(".setting")!.toggleAttribute("data-in-use", slotOf(saved()!) === slot);
    }
    search.disabled = !ready;
    $<HTMLButtonElement>("theme-import").disabled = !ready || !native();
    $("theme-import").title = native() ? "" : "Available in the desktop app.";
    $("theme-revert").hidden = !undo;
    renderFilters();
    renderStage();
    renderGrid();
  }

  function focusCard(id: string) {
    const target = grid.querySelector<HTMLElement>('[data-theme-id="' + CSS.escape(id) + '"] .theme-card-use');
    if (!target) return;
    wantedCard = "";
    // A theme dialog closes after this and returns the focus to the button that opened it.
    setTimeout(() => {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "center" });
    });
  }

  grid.addEventListener("pointerover", event => {
    if (event.pointerType !== "touch") preview((event.target as Element).closest<HTMLElement>(".theme-card")?.dataset.themeId ?? null);
  });
  grid.addEventListener("pointerleave", () => preview(null));
  grid.addEventListener("focusin", event => preview((event.target as Element).closest<HTMLElement>(".theme-card")?.dataset.themeId ?? null));
  grid.addEventListener("focusout", event => { if (!grid.contains(event.relatedTarget as Node | null)) preview(null); });
  shelf.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !undo || !(event.target as Element).closest("#theme-grid, #theme-revert") || document.querySelector(":popover-open")) return;
    event.preventDefault();
    revert();
  });
  search.oninput = renderGrid;
  $("theme-revert").onclick = revert;
  $("theme-import").onclick = importTheme;
  $("theme-export").onclick = event => {
    const look = currentLook();
    menu(event.currentTarget as HTMLElement, "Export " + look.name, [el("strong", look.name), ...exportActions(() => look)]);
  };

  return {
    themeFor, render, sync, load,
    /** Settings arrived. They carry the theme in use, so the first paint is already right; the gallery follows. */
    start(theme) {
      if (theme) definitions.set(theme.id, asTheme(theme));
      if (!writing && (!restored || (theme?.id ?? null) !== active)) adopt(theme?.id ?? null);
      if (phase === "idle") void load();
    },
    /** The catalog installed and applied a theme. Show it like a choice made here. */
    async applied(id) {
      await load();
      const theme = definitions.get(id);
      if (theme && slotOf(saved()!) !== theme.appearance && saved()!.theme !== "system") await setMode(theme.appearance);
    },
    /** Back to the preset colors in both slots. */
    async reset() {
      await writing;
      if (active) await request("/api/themes/apply", "POST", { id: null });
      active = undo = null;
      slots = { light: "", dark: "" };
      remember();
    },
    choose,
    currentName: () => current()?.name,
    /** Make a linked card visible before the settings shell looks for it. */
    reveal(anchor) {
      const id = /^themes\.([a-z0-9-]+)$/.exec(anchor)?.[1];
      if (!id) return;
      if (phase !== "ready") { wantedCard = id; return; }
      if (grid.querySelector('[data-theme-id="' + id + '"]')) return;
      search.value = "";
      filter = "all";
      render();
    },
    entities: open => entries.map(entry => ({ title: entry.name, section: "Themes · " + title(entry.appearance),
      terms: "theme colors " + entry.appearance, tags: ["theme", "global"], run: () => open(entry.id) })),
  };
}
