import { BROWSER_LIMITS, REF, type ElementInfo } from "./specs.js";
import type { BrowserSnapshotElement, BrowserToolResult } from "./agent.js";

// ---------------------------------------------------------------------------
// Page scripts. These fixed sources run in an isolated world; arguments are
// JSON data. The isolated world keeps the ref map where page scripts cannot
// read or replace it.
// ---------------------------------------------------------------------------

const PAGE_HELPERS = String.raw`
const L = ${JSON.stringify({ elements: BROWSER_LIMITS.elements, text: BROWSER_LIMITS.text, name: BROWSER_LIMITS.name, value: BROWSER_LIMITS.value, href: BROWSER_LIMITS.href })};
const clip = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const IMPLICIT = { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", SUMMARY: "button" };
const INPUT_ROLES = { checkbox: "checkbox", radio: "radio", button: "button", submit: "button", reset: "button", image: "button", range: "slider", search: "searchbox" };
const roleOf = (el) => el.getAttribute("role") || (el.tagName === "INPUT" ? INPUT_ROLES[el.type] || "textbox" : IMPLICIT[el.tagName]) || (el.isContentEditable ? "textbox" : "generic");
const nameOf = (el) => {
  const labelled = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)?.innerText || "").join(" ");
  const labels = el.labels ? [...el.labels].map((label) => label.innerText).join(" ") : "";
  // A select's own text lists every option, which is not its name.
  const own = el.tagName === "SELECT" ? "" : el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type) ? el.value : el.innerText;
  return clip(el.getAttribute("aria-label") || labelled || labels || own || el.getAttribute("placeholder") ||
    el.getAttribute("title") || el.getAttribute("alt") || el.querySelector?.("img[alt]")?.getAttribute("alt") || el.getAttribute("name") || "", L.name);
};
const submits = (el) => Boolean(el.form) && ((el.tagName === "BUTTON" && el.type === "submit") ||
  (el.tagName === "INPUT" && (el.type === "submit" || el.type === "image")));
const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", "date", "datetime-local", "month", "week", "time", ""]);
const fillable = (el) => el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable ||
  (el.tagName === "INPUT" && TEXT_TYPES.has(el.type));
const visible = (el) => {
  const box = el.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) !== 0;
};
const describe = (el, ref) => {
  const item = { ref, role: roleOf(el), name: nameOf(el) };
  if (el.tagName === "INPUT") item.type = el.type;
  if (fillable(el) && !el.isContentEditable && el.type !== "password") item.value = clip(el.value, L.value);
  if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) item.checked = el.checked;
  if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
  if (el.tagName === "A" && el.href) item.href = String(el.href).slice(0, L.href);
  if (submits(el)) item.submits = true;
  return item;
};
const lookup = (ref) => {
  const store = globalThis.__penguinBrowserRefs;
  if (!store || store.doc !== document) return { error: "expired" };
  const el = store.refs.get(ref);
  if (!el) return { error: "unknown" };
  if (!el.isConnected) return { error: "detached" };
  return { el };
};
`;

const SELECTOR = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox]," +
  "[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=textbox],[role=combobox],[role=searchbox]," +
  "[contenteditable=''],[contenteditable=true]";

function script(body: string, ...args: unknown[]) {
  return `(() => {${PAGE_HELPERS}\nreturn (${body})(${args.map((arg) => JSON.stringify(arg)).join(", ")});\n})()`;
}

export const PAGE_SCRIPTS = Object.freeze({
  snapshot: () => script(`() => {
    const refs = new Map();
    globalThis.__penguinBrowserRefs = { doc: document, refs };
    const elements = [];
    let elementsTruncated = false;
    for (const el of document.querySelectorAll(${JSON.stringify(SELECTOR)})) {
      if (!visible(el)) continue;
      if (elements.length >= L.elements) { elementsTruncated = true; break; }
      const ref = "e" + (refs.size + 1);
      refs.set(ref, el);
      elements.push(describe(el, ref));
    }
    const text = String(document.body?.innerText ?? "").replace(/\\s+/g, " ").trim();
    return { text: text.slice(0, L.text), textTruncated: text.length > L.text, elements, elementsTruncated };
  }`),
  /** Scroll the element into view and report where a click would land. */
  locate: (ref: string) => script(`(ref) => {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    const hasViewport = window.innerWidth > 0 && window.innerHeight > 0;
    if (hasViewport) el.scrollIntoView({ block: "center", inline: "center" });
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const hit = hasViewport ? document.elementFromPoint(x, y) : null;
    const covered = !visible(el) || (hasViewport && (!hit || !(hit === el || el.contains(hit) || hit.closest?.("label")?.control === el)));
    const item = describe(el, ref);
    return { x, y, covered, hasViewport, info: { tag: el.tagName.toLowerCase(), role: item.role, name: item.name, type: item.type,
      href: item.href, inForm: Boolean(el.form || el.closest("form")), submits: Boolean(item.submits), fillable: fillable(el),
      autocomplete: el.getAttribute("autocomplete") || undefined, disabled: Boolean(item.disabled) } };
  }`, ref),
  click: (ref: string) => script(`(ref) => {
    const found = lookup(ref);
    if (found.error) return found;
    found.el.focus?.();
    found.el.click();
    return { ok: true };
  }`, ref),
  fill: (ref: string, value: string, submit: boolean) => script(`(ref, value, submit) => {
    const found = lookup(ref);
    if (found.error) return found;
    const el = found.el;
    if (!fillable(el)) return { error: "not_fillable" };
    if (el.disabled || el.readOnly) return { error: "read_only" };
    el.focus();
    if (el.tagName === "SELECT") {
      const options = [...el.options];
      const option = options.find((item) => item.value === value) || options.find((item) => item.label.trim() === value.trim());
      if (!option) return { error: "no_option" };
      el.value = option.value;
    } else if (el.isContentEditable) {
      document.execCommand("selectAll");
      document.execCommand("insertText", false, value);
    } else {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
      if (setter) setter.call(el, value); else el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    if (!submit) return { ok: true, submitted: false };
    const form = el.form || el.closest("form");
    if (form) { form.requestSubmit(); return { ok: true, submitted: true }; }
    return { ok: true, submitted: false };
  }`, ref, value, submit),
  hasText: (text: string) => script(`(text) => String(document.body?.innerText ?? "").includes(text)`, text),
});


export function clean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

export function originOf(url: string) {
  try { return /^https?:$/.test(new URL(url).protocol) ? new URL(url).origin : ""; }
  catch { return ""; }
}

export function sanitizeElement(raw: unknown): BrowserSnapshotElement | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.ref !== "string" || !REF.test(item.ref)) return undefined;
  const element: BrowserSnapshotElement = { ref: item.ref, role: clean(item.role, 40) || "generic", name: clean(item.name, BROWSER_LIMITS.name) };
  if (typeof item.type === "string") element.type = clean(item.type, 40);
  if (typeof item.value === "string" && element.type !== "password") element.value = clean(item.value, BROWSER_LIMITS.value);
  if (typeof item.checked === "boolean") element.checked = item.checked;
  if (item.disabled === true) element.disabled = true;
  if (typeof item.href === "string") element.href = clean(item.href, BROWSER_LIMITS.href);
  if (item.submits === true) element.submits = true;
  return element;
}

export function sanitizeInfo(raw: unknown): ElementInfo {
  const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    tag: clean(item.tag, 40), role: clean(item.role, 40), name: clean(item.name, BROWSER_LIMITS.name),
    type: typeof item.type === "string" ? clean(item.type, 40) : undefined,
    href: typeof item.href === "string" ? clean(item.href, BROWSER_LIMITS.href) : undefined,
    inForm: item.inForm === true, submits: item.submits === true, fillable: item.fillable === true,
    autocomplete: typeof item.autocomplete === "string" ? clean(item.autocomplete, 80) : undefined,
    disabled: item.disabled === true,
  };
}

/** Keep a tool result under the byte limit by trimming page content. */
export function boundResult(result: BrowserToolResult): BrowserToolResult {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  if (size(result) <= BROWSER_LIMITS.resultBytes || !result.page) return result;
  const page = { ...result.page, elements: [...result.page.elements] };
  const bounded = { ...result, page };
  while (page.elements.length && size(bounded) > BROWSER_LIMITS.resultBytes) {
    page.elements.pop();
    page.elementsTruncated = true;
  }
  while (page.text && size(bounded) > BROWSER_LIMITS.resultBytes) {
    page.text = page.text.slice(0, Math.floor(page.text.length / 2));
    page.textTruncated = true;
  }
  return bounded;
}
