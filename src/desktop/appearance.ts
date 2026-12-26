import type { ApiRequest } from "./api-client.js";
import type { DomQuery, ElFn } from "./renderer-types.js";
import { contrastRatio, hexToHsb, hsbToHex, normalizePalette, type ThemeDefinition, type ThemePalette } from "./theme.js";
import { apply, fields, meter, mountThemeShelf, systemDark, type AppearanceUi, type ColorRole, type Look, type Meter, type PaintedColors,
  type PaletteRole, type AppearanceDeps, type StoredLook, type ThemeShelf } from "./theme-shelf-ui.js";

/** `theme` is a radio group, the others are selects. */
interface AppearanceForm extends HTMLFormElement {
  readonly elements: HTMLFormControlsCollection & Record<Exclude<LookField, "theme">, HTMLSelectElement> & { readonly theme: RadioNodeList };
}
type LookField = typeof fields[number];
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

const roles: Record<PaletteRole, ColorRole> = { background: "canvas", surface: "surface", text: "text", accent: "accent" };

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

export function mountAppearance({ $, state, request, ui, onState = () => {}, onBeforeEdit, onAfterEdit, onInvalidate }: AppearanceDeps) {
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
  let saved: Look | undefined, latest: Look | undefined, pending: Look | null | undefined, timer: ReturnType<typeof setTimeout> | undefined, saving = false, writing = Promise.resolve();
  const report = mountReport($("role-meters"), ui, key => {
    role.value = key;
    preview();
    hex.focus();
  });
  // The saved look of the whole window: presets, then the theme in use, then custom colors.
  const paintApp = () => apply(document.documentElement, saved!, shelf.themeFor(saved!));
  const shelf: ThemeShelf = mountThemeShelf({ $, state, request, ui, onState: (value, retry) => onState(value, "theme-shelf", retry),
    onBeforeEdit, onAfterEdit, onInvalidate,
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
    if (!hsb.includes(source as HTMLInputElement)) hexToHsb(color).forEach((value, i) => { hsb[i].value = String(value); });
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
    latest = { ...saved!, palette: { ...saved!.palette } };
    paintApp();
    preview();
    shelf.render();
  }

  // An incomplete color is not saved, so it counts as an unsaved edit.
  const settle = () => onState(partialHex.size ? "dirty" : "saved");

  // Serialize writes. Edits made during a request replace only its queued successor.
  // Resolves once nothing is queued or being written. A failed write without a successor ends the queue.
  async function flush() {
    clearTimeout(timer);
    do {
      if (!saving && pending) writing = write();
      await writing;
    } while (saving || pending);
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
    onBeforeEdit?.();
    const next = draft();
    latest = next;
    preview(source);
    onAfterEdit?.();
    if (!state.boot?.native) return;
    pending = next;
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
  render.currentLook = (): Look | null => {
    const current = latest ?? pending ?? saved;
    return current ? { ...current, palette: { ...current.palette } } : null;
  };
  render.restoreLook = async (target: Look): Promise<boolean> => {
    partialHex.clear();
    for (const key of fields) form.elements[key].value = target[key];
    palette = { ...target.palette };
    latest = { ...target, palette: { ...target.palette } };
    preview();
    if (!state.boot?.native) {
      if (saved) {
        saved = latest;
        paintApp();
      }
      return true;
    }
    pending = latest;
    if (status.textContent !== "Saving…") status.textContent = "Saving…";
    onState("pending");
    await flush();
    return JSON.stringify(saved) === JSON.stringify(target);
  };
  render.announce = announce;
  render.themes = shelf;
  return render;
}
