import { contrastRatio, hexToHsb, hsbToHex, normalizePalette, themeColors } from "./theme.js";

const fields = ["theme", "accent", "systemColor", "density"];
const roles = { background: "canvas", surface: "surface", text: "text", accent: "accent" };
const systemDark = matchMedia("(prefers-color-scheme: dark)");

function apply(node, appearance) {
  for (const key of fields) node.dataset[key] = appearance[key];
  const dark = appearance.theme === "system" ? systemDark.matches : appearance.theme === "dark";
  const { scheme, ...colors } = themeColors(appearance.systemColor, appearance.accent, dark, appearance.palette);
  node.style.colorScheme = scheme;
  for (const [role, color] of Object.entries(colors)) node.style.setProperty("--" + role, color);
  return colors;
}

export function mountAppearance({ $, state, request, onState = () => {} }) {
  const form = $("appearance");
  const status = $("appearance-status");
  const hex = $("palette-hex");
  const role = $("palette-role");
  const picker = $("palette-color");
  const hsb = ["palette-hue", "palette-saturation", "palette-brightness"].map($);
  // Keep incomplete edits out of the saved overrides, including across role and project changes.
  const partialHex = new Map();
  const hexError = "Enter a six-digit HEX color, e.g. #71e1f7.";
  let palette = {};
  let saved, pending, timer, saving = false, writing = Promise.resolve();

  function draft() {
    return { ...Object.fromEntries(new FormData(form)), palette: { ...palette } };
  }

  function preview(source) {
    const colors = apply($("appearance-preview"), draft());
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
    if (!hsb.includes(source)) hexToHsb(color).forEach((value, i) => { hsb[i].value = value; });
    showError();
    const text = contrastRatio(colors.text, colors.canvas).toFixed(2);
    const action = contrastRatio(colors.ink, colors.accent).toFixed(2);
    const adjusted = Object.keys(palette).some(key => colors[roles[key]] !== palette[key]);
    $("palette-contrast").textContent = "Text " + text + ":1 · Button " + action + ":1" +
      (adjusted ? " · Colors adjusted for readability" : "");
  }

  function showError() {
    const message = hex.validationMessage || (hsb.some(input => !input.validity.valid) ? "Enter HSB values in range." : "");
    if ($("palette-error").textContent !== message) $("palette-error").textContent = message;
  }

  function report(message) {
    status.textContent = message;
    $("appearance-announcement").textContent = message;
  }

  function restore() {
    for (const key of fields) form.elements[key].value = saved[key];
    palette = { ...saved.palette };
    apply(document.documentElement, saved);
    preview();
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
    const next = pending;
    pending = null;
    saving = true;
    try {
      await request("/api/preferences", "PUT", { ...next, kind: "appearance" });
      saved = state.boot.appearance = next;
      apply(document.documentElement, saved);
      if (!pending) {
        report("Saved");
        settle();
      }
    } catch (error) {
      if (!pending) {
        restore();
        report("Not saved. " + error.message);
        // The last saved appearance is active again, so nothing is left to retry.
        settle();
      }
    } finally {
      saving = false;
      if (pending) void flush();
    }
  }

  function changed(source) {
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
    } else if (hsb.includes(target)) {
      if (hsb.some(input => !input.validity.valid)) return showError();
      partialHex.delete(key);
      palette[key] = hsbToHex(...hsb.map(input => input.valueAsNumber));
    }
    changed(target);
  };
  $("palette-reset").onclick = () => {
    partialHex.delete(role.value);
    delete palette[role.value];
    changed();
  };
  form.onsubmit = event => { event.preventDefault(); void flush(); };
  systemDark.onchange = () => {
    if (!saved) return;
    apply(document.documentElement, saved);
    preview();
  };
  // Closing the window must not lose the edit the timer still holds.
  addEventListener("beforeunload", () => void flush());
  function render(appearance) {
    if (pending || saving) return;
    saved = { density: "normal", ...appearance, palette: normalizePalette(appearance.palette) };
    restore();
    if (!state.boot.native) status.textContent = "Preview only · Save in the desktop app";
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
  return render;
}
