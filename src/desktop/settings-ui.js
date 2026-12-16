// Search the live controls. Never index form values, credentials or user instructions.
export function mountSettings({ $, show, button, el }) {
  const nav = $("settings-categories");
  const panels = [...document.querySelectorAll("[data-settings-panel]")];
  const search = $("settings-search");
  const results = $("settings-results");
  const detail = document.querySelector(".settings-detail");

  function select(key) {
    for (const item of nav.children) {
      if (item.dataset.settings === key) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== key;
    detail.scrollTop = 0;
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
  $("settings-permissions").onclick = () => {
    show("chat");
    $("permission-picker").open = true;
    $("permission-picker").querySelector("summary").focus();
  };

  function jump(key, control) {
    select(key);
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
  return find;
}
