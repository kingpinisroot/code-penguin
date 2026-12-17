// Search the live controls. Never index form values, credentials or user instructions.
export function mountSettings({ $, show, button, el, onNavigate }) {
  const nav = $("settings-categories");
  const panels = [...document.querySelectorAll("[data-settings-panel]")];
  const search = $("settings-search");
  const results = $("settings-results");
  const detail = document.querySelector(".settings-detail");

  function select(key, restoring = false) {
    if (!panels.some(panel => panel.dataset.settingsPanel === key)) return;
    for (const item of nav.children) {
      if (item.dataset.settings === key) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== key;
    detail.scrollTop = 0;
    onNavigate?.(true, restoring);
  }
  nav.onclick = event => {
    const item = event.target.closest("[data-settings]");
    if (item) select(item.dataset.settings);
  };
  for (const link of detail.querySelectorAll("[data-open-view]")) {
    link.onclick = () => {
      const view = link.dataset.openView;
      show(view);
      const heading = $(view + "-title");
      heading.tabIndex = -1;
      heading.focus();
    };
  }

  function focusControl(control) {
    const disclosure = control.closest("details");
    if (disclosure) disclosure.open = true;
    // Prompt fields depend on the selected mode. Never change it during search.
    if (control.closest("label[hidden]")) control = $("prompt-settings").elements.promptMode;
    if (control.matches(":disabled")) {
      control = control.closest("label, .section-block, .settings-links") ?? control.parentElement;
      control.tabIndex = -1;
    }
    control.focus({ preventScroll: true });
    (control.closest("label") ?? control).scrollIntoView({ block: "center" });
  }

  function jump(key, control) {
    select(key);
    focusControl(control);
  }

  // Every anchor emitted by the server's settings catalog resolves to the live
  // control, including controls that are radio groups or sit inside disabled
  // fieldsets until a provider or project is configured.
  const anchorSelectors = {
    theme: '[name="theme"]:checked, [name="theme"]',
    accent: '[name="accent"]:checked, [name="accent"]',
    "system-color": '[name="systemColor"]:checked, [name="systemColor"]',
    palette: "#palette-role",
    density: '[name="density"]',
    "enter-to-send": '[name="enterToSend"]',
    "during-run": '[name="duringRunMode"]',
    autonomy: "#autonomy",
    communication: '[name="communication"]',
    "system-prompt": '[name="promptMode"]',
    "custom-instructions": '#custom-instructions [name="customInstructions"], [name="customInstructions"]',
    "workflow-instructions": '#workflow-instructions [name="workflowInstructions"], [name="workflowInstructions"]',
    providers: "#add-provider, #providers",
    "default-provider": "#default-provider",
    "default-model": "#default-model",
    fallbacks: "#edit-fallbacks",
    "max-turns": '[name="maxTurns"]',
    "auto-continue": '[name="autoContinue"]',
    runtimes: "#settings-runtimes",
    permissions: "#default-permission-preset, #settings-permissions",
    "default-permission-preset": "#default-permission-preset",
    "project-instructions": '#project-behavior [name="instructions"], #runtime-project-folder',
    trust: "#settings-trust",
    integrations: "#settings-integrations [data-open-view]",
  };
  function anchorControl(panel, anchor) {
    if (!panel) return null;
    const selector = Object.hasOwn(anchorSelectors, anchor) ? anchorSelectors[anchor] : null;
    if (!selector) return panel.querySelector('#' + CSS.escape(anchor) + ', [name="' + CSS.escape(anchor) + '"]');
    const [preferred, ...fallbacks] = selector.split(", ");
    return panel.querySelector(preferred) ?? (fallbacks.length ? panel.querySelector(fallbacks.join(", ")) : null);
  }

  const text = node => [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE)
    .map(child => child.textContent.trim()).join(" ").trim();
  function find() {
    const query = search.value.toLowerCase().trim();
    results.replaceChildren();
    results.hidden = !query;
    nav.hidden = Boolean(query);
    $("settings-count").textContent = "";
    if (!query) return;
    for (const panel of panels) {
      const key = panel.dataset.settingsPanel;
      const section = nav.querySelector('[data-settings="' + key + '"]').textContent;
      const controls = panel.querySelectorAll("input, select, textarea, summary, button:not([type=submit]), [data-search]");
      for (const control of controls) {
        if (control.closest("#providers") && !control.matches("button")) continue;
        const label = control.labels?.[0];
        const legend = control.closest("fieldset")?.querySelector("legend")?.textContent;
        const heading = control.closest(".section-block")?.querySelector("h2");
        const name = control.dataset.search || control.ariaLabel || (label ? text(label) || label.textContent : text(control));
        const title = [legend, name].filter(Boolean).join(" · ");
        const provider = control.closest("[data-provider-id]")?.querySelector("h3")?.textContent;
        const terms = [key, title, heading && text(heading), control.name, control.id,
          key === "interface" && "general", provider].filter(Boolean).join(" ").toLowerCase();
        if (!title || !query.split(/\s+/).every(word => terms.includes(word))) continue;
        const row = button(title, () => jump(key, control));
        row.prepend(el("small", provider ? section + " · " + provider : section));
        results.append(row);
      }
    }
    const count = results.childElementCount;
    $("settings-count").textContent = count ? count + (count === 1 ? " result" : " results") : "No matching settings";
  }
  search.oninput = find;
  search.onkeydown = event => {
    if (event.key === "Enter") results.firstElementChild?.click();
    if (event.key === "ArrowDown" && results.firstElementChild) {
      event.preventDefault();
      results.firstElementChild.focus();
    }
    if (event.key === "Escape") { search.value = ""; find(); }
  };
  return {
    find,
    select(key, anchor, { restoring = false } = {}) {
      search.value = "";
      find();
      select(key, restoring);
      if (!anchor) return;
      const panel = panels.find(item => item.dataset.settingsPanel === key);
      const control = anchorControl(panel, anchor);
      if (control) focusControl(control);
    },
  };
}
